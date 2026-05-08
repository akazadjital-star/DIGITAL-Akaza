import axios from 'axios';
axios.post("https://pay.chargily.net/test/api/v2/checkouts", {
  amount: 1000,
  currency: "dzd",
  success_url: "https://example.com/success",
  failure_url: "https://example.com/failure",
  metadata: [
    {"userId": "my_user_123"},
    {"type": "order"}
  ]
}, {
  headers: {
    "Authorization": "Bearer test_sk_ULTiCwX6XqCPWuonQ0htMrC5qWXwLzmHByWPpZTk",
    "Content-Type": "application/json"
  }
}).then(r => console.log("SUCCESS:", r.data.checkout_url)).catch(e => console.error("ERROR:", e.response?.data || e.message));
