const admin = require('firebase-admin');
const { getFirestore } = require('firebase-admin/firestore');
const fs = require('fs');
const path = require('path');

// Initialize Firebase Admin SDK
if (!admin.apps.length) {
  const serviceAccountPath = path.join(__dirname, '..', 'stepz-attendance-prod-firebase-adminsdk-fbsvc-42263c0b8a.json');

  if (fs.existsSync(serviceAccountPath)) {
    try {
      const serviceAccount = require(serviceAccountPath);
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
      console.log('Firebase Admin SDK initialized successfully using local service account file.');
    } catch (e) {
      console.error('Failed to load local service account file:', e);
    }
  } else {
    const projectId = process.env.FIREBASE_PROJECT_ID;
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    let privateKey = process.env.FIREBASE_PRIVATE_KEY;

    if (!projectId || !clientEmail || !privateKey) {
      console.error('Missing Firebase configuration environment variables and local service account file.');
    } else {
      if (privateKey.startsWith('"') && privateKey.endsWith('"')) {
        privateKey = privateKey.substring(1, privateKey.length - 1);
      }
      privateKey = privateKey.replace(/\\n/g, '\n');

      admin.initializeApp({
        credential: admin.credential.cert({
          projectId,
          clientEmail,
          privateKey,
        }),
      });
      console.log('Firebase Admin SDK initialized successfully using environment variables.');
    }
  }
}

/**
 * Helper to dispatch multicast messages in chunks of 500
 */
async function sendMulticastInChunks(tokens, messagePayload) {
  const chunkSize = 500;
  let successCount = 0;
  let failureCount = 0;
  const responses = [];

  for (let i = 0; i < tokens.length; i += chunkSize) {
    const chunk = tokens.slice(i, i + chunkSize);
    try {
      const result = await admin.messaging().sendEachForMulticast({
        tokens: chunk,
        ...messagePayload,
      });
      successCount += result.successCount;
      failureCount += result.failureCount;

      result.responses.forEach((resp, idx) => {
        responses.push({
          token: chunk[idx],
          success: resp.success,
          error: resp.error ? resp.error.message : null,
          messageId: resp.messageId || null,
        });
      });
    } catch (e) {
      console.error('Failed to send multicast chunk:', e);
      failureCount += chunk.length;
      chunk.forEach(t => {
        responses.push({
          token: t,
          success: false,
          error: e.message,
        });
      });
    }
  }

  return { successCount, failureCount, responses };
}

module.exports = async (req, res) => {
  // CORS configuration
  res.setHeader('Access-Control-Allow-Credentials', true);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
  );

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  try {
    // Determine target month key (e.g. "2026-08")
    const indiaTimeStr = new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" });
    const indiaDate = new Date(indiaTimeStr);
    const defaultYear = indiaDate.getFullYear();
    const defaultMonth = String(indiaDate.getMonth() + 1).padStart(2, '0');
    const defaultMonthKey = `${defaultYear}-${defaultMonth}`;

    const monthKey = req.query.month || (req.body && req.body.month) || defaultMonthKey;

    // 1. Query payslips for monthKey from Firestore
    const payslipsSnap = await getFirestore('default')
      .collection('payslips')
      .where('month', '==', monthKey)
      .get();

    let totalDue = 0;
    let pendingCount = 0;
    const pendingEmployees = [];

    payslipsSnap.forEach(doc => {
      const data = doc.data();
      const status = (data.status || '').toLowerCase();
      const netSalary = parseFloat(data.netSalary || 0);
      const paidAmount = parseFloat(data.paidAmount || 0);
      const remainingBalance = Math.max(0, netSalary - paidAmount);

      if (status !== 'paid' && status !== 'fully_paid' && remainingBalance > 0) {
        totalDue += remainingBalance;
        pendingCount += 1;
        pendingEmployees.push({
          name: data.employeeName || 'Employee',
          due: remainingBalance,
        });
      }
    });

    if (pendingCount === 0 || totalDue <= 0) {
      return res.status(200).json({
        success: true,
        message: `No pending salary due for month ${monthKey}.`,
        totalDue: 0,
        pendingCount: 0,
      });
    }

    const formattedDue = totalDue.toLocaleString('en-IN', { maximumFractionDigits: 0 });
    const title = `💰 Salary Payout Due Alert (${monthKey})`;
    const body = `Total Salary Due: ₹${formattedDue} across ${pendingCount} employees. Please review and disburse pending salaries.`;
    const route = '/admin/payroll';
    const type = 'salary_due_reminder';

    // 2. Fetch admin & payroll assigned FCM tokens from Firestore users collection
    const usersSnap = await getFirestore('default').collection('users').get();
    const adminTokens = [];

    usersSnap.forEach(doc => {
      const data = doc.data();
      const role = (data.role || 'employee').toLowerCase().trim();
      const isPayrollAssigned = data.canManagePayroll === true || data.isPayrollAssigned === true;

      if ((role === 'admin' || role === 'hr' || role === 'payroll' || role === 'payroll_assigned' || isPayrollAssigned) &&
          data.fcmToken && typeof data.fcmToken === 'string' && data.fcmToken.trim().length > 0) {
        adminTokens.push(data.fcmToken.trim());
      }
    });

    // 3. Record in Firestore notifications collection
    await getFirestore('default').collection('notifications').add({
      title,
      body,
      type,
      targetRole: 'admin',
      read: false,
      route,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      data: {
        monthKey,
        totalDue,
        pendingCount,
      },
    });

    if (adminTokens.length === 0) {
      return res.status(200).json({
        success: true,
        message: `Salary due notification saved to Firestore, but no Admin devices with active FCM tokens were found.`,
        totalDue,
        pendingCount,
        formattedDue,
      });
    }

    // 4. Send FCM Push Notification via Admin SDK
    const messagePayload = {
      notification: {
        title,
        body,
      },
      data: {
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
        type,
        route,
        monthKey,
        totalDue: String(totalDue),
        pendingCount: String(pendingCount),
      },
      android: {
        priority: 'high',
        notification: {
          sound: 'default',
          clickAction: 'FLUTTER_NOTIFICATION_CLICK',
          channelId: 'high_importance_channel',
        },
      },
      apns: {
        headers: {
          'apns-priority': '10',
        },
        payload: {
          aps: {
            alert: {
              title,
              body,
            },
            sound: 'default',
            badge: 1,
          },
        },
      },
    };

    const result = await sendMulticastInChunks(adminTokens, messagePayload);

    return res.status(200).json({
      success: true,
      message: `Salary reminder push notification successfully sent to ${result.successCount} Admin devices!`,
      summary: {
        monthKey,
        totalDue,
        formattedDue,
        pendingCount,
        totalAdminDevices: adminTokens.length,
        successCount: result.successCount,
        failureCount: result.failureCount,
      },
    });

  } catch (error) {
    console.error('Error in salary-reminder endpoint:', error);
    return res.status(500).json({
      error: 'Internal Server Error',
      details: error.message,
    });
  }
};
