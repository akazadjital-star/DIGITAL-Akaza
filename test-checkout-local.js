import axios from 'axios';
axios.post("http://localhost:3000/api/create-checkout", {
  amount: 1000,
  id: "test1234",
  type: "recharge",
  userId: "user_test"
}).then(r => console.log("SUCCESS:", r.data)).catch(e => console.error("ERROR:", e.response?.data || e.message));
