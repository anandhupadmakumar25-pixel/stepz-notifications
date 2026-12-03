const admin = require('firebase-admin');
const { getFirestore } = require('firebase-admin/firestore');
const fs = require('fs');
const path = require('path');

// Initialize Firebase Admin SDK
let firebaseInitError = null;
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
      firebaseInitError = e.message;
      console.error('Failed to load local service account file:', e);
    }
  } else {
    const projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
    const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || '').trim();
    let privateKey = (process.env.FIREBASE_PRIVATE_KEY || '').trim();

    if (!projectId || !clientEmail || !privateKey) {
      firebaseInitError = 'Missing Firebase configuration environment variables (FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY).';
      console.error(firebaseInitError);
    } else {
      try {
        if ((privateKey.startsWith('"') && privateKey.endsWith('"')) ||
            (privateKey.startsWith("'") && privateKey.endsWith("'"))) {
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
      } catch (e) {
        firebaseInitError = e.message;
        console.error('Failed to initialize Firebase Admin SDK from env vars:', e);
      }
    }
  }
}

/**
 * Helper to dispatch multicast messages in chunks of 500 (FCM API limitation)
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
      console.error(`Failed to send multicast chunk:`, e);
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

  // Security check: Only allow requests authenticated via x-vercel-cron header, Authorization Bearer token, or manual trigger parameters
  const authHeader = req.headers['authorization'];
  const cronSecret = process.env.CRON_SECRET;

  const isVercelCron = req.headers['x-vercel-cron'] === '1';
  const hasValidAuthHeader = cronSecret && authHeader === `Bearer ${cronSecret}`;
  const isManualTrigger = (cronSecret && req.query.secret === cronSecret) || req.query.trigger === 'true';

  if (!isVercelCron && !hasValidAuthHeader && !isManualTrigger) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }

  if (!admin.apps.length) {
    return res.status(500).json({
      error: 'Firebase Admin SDK not initialized.',
      detail: firebaseInitError,
      envCheck: {
        hasProjectId: Boolean(process.env.FIREBASE_PROJECT_ID),
        hasClientEmail: Boolean(process.env.FIREBASE_CLIENT_EMAIL),
        hasPrivateKey: Boolean(process.env.FIREBASE_PRIVATE_KEY),
      },
    });
  }

  try {
    // 1. Calculate time in India (IST)
    const indiaTimeStr = new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" });
    const indiaDate = new Date(indiaTimeStr);
    const dayOfWeek = indiaDate.getDay(); // 0 = Sunday, 1 = Monday, ..., 6 = Saturday
    const dayOfMonth = indiaDate.getDate();
    const hourStr = indiaDate.getHours();

    // 2. Validate Working Days:
    // Sunday (0) is a holiday
    if (dayOfWeek === 0) {
      return res.status(200).json({ status: 'Skipped: Sunday is a holiday.' });
    }

    // 2nd Saturday is a holiday
    const isSecondSaturday = dayOfWeek === 6 && dayOfMonth >= 8 && dayOfMonth <= 14;
    if (isSecondSaturday) {
      return res.status(200).json({ status: 'Skipped: 2nd Saturday is a holiday.' });
    }

    // 3. Generate dateKey for today (yyyy-MM-dd)
    const year = indiaDate.getFullYear();
    const month = String(indiaDate.getMonth() + 1).padStart(2, '0');
    const day = String(indiaDate.getDate()).padStart(2, '0');
    const dateKey = `${year}-${month}-${day}`;

    // 4. Retrieve all users from Firestore with role 'employee' who have an FCM token
    const usersSnapshot = await getFirestore('default').collection('users').get();
    const employees = [];
    usersSnapshot.forEach(doc => {
      const data = doc.data();
      const role = (data.role || 'employee').toLowerCase().trim();
      if (role === 'employee' && data.fcmToken && typeof data.fcmToken === 'string' && data.fcmToken.trim().length > 0) {
        employees.push({
          uid: doc.id,
          fcmToken: data.fcmToken.trim(),
          name: data.name || 'Employee'
        });
      }
    });

    if (employees.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'No employees with active FCM tokens found in Firestore.',
        timeZoneInfo: {
          indiaTime: indiaTimeStr,
          dateKey,
          hour: hourStr
        }
      });
    }

    // 5. Query attendance collection for today's dateKey
    const attendanceSnapshot = await getFirestore('default')
      .collection('attendance')
      .where('dateKey', '==', dateKey)
      .get();

    const checkedInUserIds = new Set();
    const checkedOutUserIds = new Set();

    attendanceSnapshot.forEach(doc => {
      const data = doc.data();
      const userId = data.userId;
      if (userId) {
        if (data.checkIn && data.checkIn !== '--') {
          checkedInUserIds.add(userId);
        }
        if (data.checkOut && data.checkOut !== '--') {
          checkedOutUserIds.add(userId);
        }
      }
    });

    // 6. Determine payload and target list based on time (Morning or Evening)
    let cutoffTime = '09:30 AM';
    let checkoutTime = '05:30 PM';
    try {
      const settingsDoc = await getFirestore('default').collection('settings').doc('attendance_settings').get();
      if (settingsDoc.exists && settingsDoc.data()) {
        cutoffTime = settingsDoc.data().lateCutoffTime || '09:30 AM';
        checkoutTime = settingsDoc.data().checkoutReminderTime || '05:30 PM';
      }
    } catch (e) {
      console.warn('Could not load attendance_settings, using defaults:', e.message);
    }

    let title = '';
    let body = '';
    let payload = '';
    let targetTokens = [];

    const isMorningTime = hourStr >= 8 && hourStr <= 10;
    const isEveningTime = hourStr >= 16 && hourStr <= 18;

    if (isMorningTime || req.query.type === 'morning') {
      // Morning punch in reminder
      title = 'Punch In Reminder ⏰';
      body = `Good morning! ${cutoffTime} is your check-in cutoff time. Please check in on time to avoid a late mark.`;
      payload = 'punch_in';

      // Targets: Employees who have NOT checked in today
      targetTokens = employees
        .filter(emp => !checkedInUserIds.has(emp.uid))
        .map(emp => emp.fcmToken);

    } else if (isEveningTime || req.query.type === 'evening') {
      // Evening punch out reminder
      title = 'Punch Out Reminder ⏰';
      body = `${checkoutTime} is your check-out time. This is a reminder for check-out.`;
      payload = 'checkout';

      // Targets: All employees who have NOT checked out yet today
      targetTokens = employees
        .filter(emp => !checkedOutUserIds.has(emp.uid))
        .map(emp => emp.fcmToken);

    } else {
      return res.status(200).json({
        status: 'No reminder scheduled for this hour.',
        hour: hourStr,
        dayOfWeek,
        dayOfMonth,
        dateKey
      });
    }

    // 7. Send notifications to targeted employees
    if (targetTokens.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'No employees require a reminder at this time.',
        timeZoneInfo: {
          indiaTime: indiaTimeStr,
          dateKey,
          hour: hourStr,
          dayOfWeek,
          dayOfMonth
        }
      });
    }

    const messagePayload = {
      notification: {
        title,
        body,
      },
      data: {
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
        type: 'general',
        route: '/employee/dashboard',
        payload: payload,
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

    const result = await sendMulticastInChunks(targetTokens, messagePayload);

    return res.status(200).json({
      success: true,
      message: `Notification successfully sent to targeted employees: ${title}`,
      summary: {
        totalDevices: targetTokens.length,
        successCount: result.successCount,
        failureCount: result.failureCount,
      },
      timeZoneInfo: {
        indiaTime: indiaTimeStr,
        dateKey,
        hour: hourStr,
        dayOfWeek,
        dayOfMonth,
      }
    });

  } catch (error) {
    console.error('Error dispatching scheduled push notification:', error);
    return res.status(500).json({
      error: 'Internal Server Error',
      details: error.message,
    });
  }
};

