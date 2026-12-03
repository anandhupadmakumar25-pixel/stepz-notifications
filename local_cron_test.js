const cronHandler = require('./api/cron.js');

// Mock response object
const mockRes = {
  statusCode: 200,
  setHeader: () => {},
  status: (code) => {
    mockRes.statusCode = code;
    return mockRes;
  },
  json: (data) => {
    console.log(`\n[STATUS ${mockRes.statusCode}] RESPONSE:`, JSON.stringify(data, null, 2));
    return mockRes;
  }
};

const req = {
  method: 'GET',
  headers: {},
  query: { trigger: 'true' }
};

// ==========================================
// TARGET SCHEDULE CONFIGURATION (LOCAL TIME)
// Change these to the local time you want to trigger the test!
// ==========================================
const TARGET_HOUR = 14;   // 24-hour format (e.g. 14 for 2:00 PM)
const TARGET_MINUTE = 0;  // Minute (e.g. 0 to 59)

console.log("=== STARTING LOCAL SCHEDULER SIMULATOR ===");
console.log(`Scheduled to trigger once local time reaches ${String(TARGET_HOUR).padStart(2, '0')}:${String(TARGET_MINUTE).padStart(2, '0')}.`);
console.log("Monitoring time... Press Ctrl+C to stop.");

let jobExecuted = false;

setInterval(() => {
  const now = new Date();
  const currentHour = now.getHours();
  const currentMinute = now.getMinutes();

  if (currentHour === TARGET_HOUR && currentMinute === TARGET_MINUTE) {
    if (!jobExecuted) {
      jobExecuted = true; // Prevent double trigger within the same minute
      console.log(`\n[${now.toLocaleTimeString()}] ⏰ Time reached! Triggering scheduled job...`);
      cronHandler(req, mockRes)
        .then(() => {
          console.log("\nJob complete. You can exit with Ctrl+C.");
        })
        .catch(console.error);
    }
  } else {
    // Reset flag once the target minute has passed
    jobExecuted = false;
  }
}, 1000);
