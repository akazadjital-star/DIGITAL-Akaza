import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import fs from "fs";
import axios from "axios";
import cron from "node-cron";
import twilio from "twilio";

import { initializeApp, getApps, cert } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Initialize Firebase Admin (Only if creds available, else fallback)
  try {
    if (getApps().length === 0) {
      if (fs.existsSync(path.join(process.cwd(), 'service-account.json'))) {
        const serviceAccountData = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'service-account.json'), 'utf8'));
        initializeApp({
          credential: cert(serviceAccountData)
        });
      } else if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        let serviceAccountData;
        try {
          serviceAccountData = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
          initializeApp({
            credential: cert(serviceAccountData)
          });
        } catch(parseErr) {
          console.error("Failed to parse FIREBASE_SERVICE_ACCOUNT:", parseErr);
          initializeApp();
        }
      } else {
        initializeApp();
      }
    }
  } catch (e) {
    console.warn("Firebase Admin could not be initialized automatically. Checkout features might be limited.", e);
  }
  const db = getApps().length > 0 ? getFirestore() : null;

  app.use(express.json());

  const otps = new Map<string, { code: string, expiry: number }>();

  // API Routes
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  app.post("/api/create-checkout", async (req, res) => {
    const { amount, id, type, userId, merchantId, successUrl, failureUrl } = req.body;
    
    try {
      const origin = req.headers.origin || (req.headers.host ? `https://${req.headers.host}` : process.env.APP_URL || "https://epay.chargily.com.dz");
      const defaultSuccess = origin + `/profile?payment=success&${type}Id=${id}`;
      const defaultFailure = origin + `/profile?payment=failure&${type}Id=${id}`;
      
      const response = await axios.post(
        "https://pay.chargily.net/test/api/v2/checkouts",
        {
          amount: amount,
          currency: "dzd",
          success_url: successUrl || defaultSuccess,
          failure_url: failureUrl || defaultFailure,
          webhook_endpoint: origin + "/api/chargily-webhook",
          metadata: [
             { "userId": userId || "unknown" },
             { "id": id },
             { "type": type },
             { "merchantId": merchantId || "admin" }
          ]
        },
        {
          headers: {
            "Authorization": "Bearer test_sk_ULTiCwX6XqCPWuonQ0htMrC5qWXwLzmHByWPpZTk",
            "Content-Type": "application/json"
          }
        }
      );
      
      res.json({ 
        checkout_url: response.data.checkout_url || response.data.url 
      });
    } catch (error: any) {
      console.error("Chargily Checkout Error:", error.response?.data || error.message);
      res.status(500).json({ error: "Failed to create checkout" });
    }
  });

  app.post("/api/chargily-webhook", async (req, res) => {
    const signature = req.headers["signature"];
    const payload = req.body;
    
    // In production, verity the signature using standard webhook verification
    // using the SECRET_KEY.

    console.log("Webhook received:", payload.type);

    if (payload.type === "checkout.paid") {
      const checkout = payload.data;
      const metadataArr = checkout.metadata || [];
      const metadata = metadataArr.reduce((acc: any, val: any) => ({ ...acc, ...val }), {});
      
      const type = metadata.type;
      const id = metadata.id;
      const userId = metadata.userId;

      if (db) {
        if (type === "recharge" && userId) {
          const userRef = db.collection("users").doc(userId);
          const doc = await userRef.get();
          if (doc.exists) {
            const currentBalance = doc.data()?.balance || 0;
            await userRef.update({ balance: currentBalance + checkout.amount });
          }
        } else if (type === "order" && id) {
          // id is orderId. Since there could be multiple items using `${orderId}_${item.id}`
          // we can just find all orders that start with orderId prefix and set payment to "قيد المراجعة"
          const snapshot = await db.collection("orders")
            .where("status", "==", "بانتظار الدفع")
            .get();
          
          const batch = db.batch();
          snapshot.forEach(doc => {
            if (doc.id.startsWith(id + "_")) {
               batch.update(doc.ref, { status: "قيد المراجعة" });
            }
          });
          await batch.commit();
        }
      }
    }
    res.status(200).send("OK");
  });

  // Simple Cron for Escrow (Runs every hour)
  cron.schedule('0 * * * *', async () => {
    if (!db) return;
    console.log("Checking for escrow release...");
    const now = Date.now();
    const twentyFourHours = 24 * 60 * 60 * 1000;

    try {
      const snapshot = await db.collection("orders").where("status", "==", "بانتظار تأكيد المشتري").get();
      const batch = db.batch();
      snapshot.forEach(doc => {
        const order = doc.data();
        if (order.deliveryTime && (now - order.deliveryTime > twentyFourHours)) {
          batch.update(doc.ref, { status: "مكتمل", autoReleased: true });
        }
      });
      await batch.commit();
    } catch (err) {
      console.error("Escrow release error:", err);
    }
  });

  app.post("/api/reset-password", async (req, res) => {
    const { email, newPassword } = req.body;
    try {
      if (getApps().length === 0) {
        return res.status(500).json({ error: "Admin SDK not initialized. Please ensure FIREBASE_SERVICE_ACCOUNT is set or running in a GCP environment." });
      }
      const user = await getAuth().getUserByEmail(email);
      await getAuth().updateUser(user.uid, { password: newPassword });
      res.json({ success: true });
    } catch (err: any) {
      console.error("Reset password error:", err);
      res.status(500).json({ error: err.message || "Failed to reset password" });
    }
  });

  app.post("/api/send-otp", async (req, res) => {
    const { phone } = req.body;
    if (!phone) return res.status(400).json({ error: "رقم الهاتف مطلوب" });

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    otps.set(phone, { code, expiry: Date.now() + 10 * 60 * 1000 }); // 10 minutes

    if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER) {
      try {
        const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
        await client.messages.create({
          body: `رمز التأكيد الخاص بك لتطبيق AKAZA هو: ${code}`,
          from: process.env.TWILIO_PHONE_NUMBER,
          to: phone
        });
        res.json({ success: true, message: "تم إرسال الرمز لرقم الهاتف" });
      } catch (err: any) {
        console.error("Twilio error:", err);
        res.status(500).json({ error: "فشل في إرسال الرمز، تأكد من إعدادات Twilio وصحة الرقم." });
      }
    } else {
      console.warn(`[DEV OTP MOCK] Sending OTP ${code} to ${phone}`);
      res.json({ success: true, message: "تم إرسال الرمز بنجاح", devCode: code });
    }
  });

  app.post("/api/verify-otp", async (req, res) => {
    const { phone, otp } = req.body;
    const record = otps.get(phone);
    
    if (!record) {
      return res.status(400).json({ error: "لم يتم طلب رمز أو انتهت صلاحيته." });
    }
    if (Date.now() > record.expiry) {
      otps.delete(phone);
      return res.status(400).json({ error: "انتهت صلاحية الرمز. يرجى طلب رمز جديد." });
    }
    if (record.code !== otp) {
      return res.status(400).json({ error: "رمز التأكيد غير صحيح." });
    }
    
    otps.delete(phone);
    res.json({ success: true });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
