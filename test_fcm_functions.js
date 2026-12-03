const sendHandler = require('./api/send.js');
const subscribeHandler = require('./api/subscribe.js');
const cronHandler = require('./api/cron.js');

// Create mock response object to capture status and JSON payload
const mockRes = () => {
  const res = {
    statusCode: 200,
    headers: {},
    setHeader: (name, val) => {
      res.headers[name] = val;
    },
    status: (code) => {
      res.statusCode = code;
      return res;
    },
    json: (data) => {
      console.log(`[STATUS ${res.statusCode}] JSON RESPONSE:`, JSON.stringify(data, null, 2));
      return res;
    },
    end: () => {
      console.log(`[STATUS ${res.statusCode}] END RESPONSE`);
      return res;
    }
  };
  return res;
};

async function runTests() {
  console.log("=== RUNNING LOCAL FCM SERVICE DIAGNOSTICS ===");

  // Test 1: Subscribe Sync All
  console.log("\n--- TEST 1: Sync all user topics ---");
  const req1 = {
    method: 'POST',
    body: {
      action: 'sync_all'
    }
  };
  try {
    await subscribeHandler(req1, mockRes());
  } catch (err) {
    console.error("Test 1 failed with error:", err);
  }



  // Test 2: Send Notification to Role
  console.log("\n--- TEST 2: Send push to admin role ---");
  const req2 = {
    method: 'POST',
    body: {
      targetRole: 'admin',
      title: 'Local Test Alert',
      body: 'This is a test notification for admins.',
      route: '/admin/attendance-requests',
      type: 'regularization_request'
    }
  };
  try {
    await sendHandler(req2, mockRes());
  } catch (err) {
    console.error("Test 2 failed with error:", err);
  }

  // Test 3: Targeted Punch In Reminder (Morning)
  console.log("\n--- TEST 3: Targeted Punch In Reminder (Morning) ---");
  const req3 = {
    method: 'GET',
    headers: {},
    query: {
      trigger: 'true',
      type: 'morning'
    }
  };
  try {
    await cronHandler(req3, mockRes());
  } catch (err) {
    console.error("Test 3 failed with error:", err);
  }

  // Test 4: Targeted Punch Out Reminder (Evening)
  console.log("\n--- TEST 4: Targeted Punch Out Reminder (Evening) ---");
  const req4 = {
    method: 'GET',
    headers: {},
    query: {
      trigger: 'true',
      type: 'evening'
    }
  };
  try {
    await cronHandler(req4, mockRes());
  } catch (err) {
    console.error("Test 4 failed with error:", err);
  }
}

runTests();

