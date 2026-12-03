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
  // Enable CORS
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

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed. Use POST.' });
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

  const {
    token,
    tokens,
    topic,
    targetUid,
    targetRole,
    title,
    body,
    type,
    route,
    imageUrl,
    data,
  } = req.body;

  if (!title || !body) {
    return res.status(400).json({ error: 'Missing title or body in request.' });
  }

  try {
    let targetTokens = [];

    // 1. Resolve target tokens dynamically from request and Firestore
    if (token) {
      targetTokens.push(token);
    } else if (tokens && Array.isArray(tokens)) {
      targetTokens = tokens;
    } else if (targetUid) {
      // Query Firestore for this specific user's token
      const userDoc = await getFirestore('default').collection('users').doc(targetUid).get();
      if (userDoc.exists && userDoc.data().fcmToken) {
        targetTokens.push(userDoc.data().fcmToken);
      } else {
        return res.status(404).json({ error: `FCM token not found for user: ${targetUid}` });
      }
    } else if (targetRole) {
      // Query Firestore for users with this specific role
      const usersRef = getFirestore('default').collection('users');
      let snapshot;
      const roleQuery = targetRole.toLowerCase().trim();

      if (roleQuery === 'all') {
        snapshot = await usersRef.get();
      } else {
        snapshot = await usersRef.where('role', '==', roleQuery).get();
      }

      snapshot.forEach(doc => {
        const userData = doc.data();
        if (userData.fcmToken && typeof userData.fcmToken === 'string' && userData.fcmToken.trim().length > 0) {
          targetTokens.push(userData.fcmToken.trim());
        }
      });

      if (targetTokens.length === 0) {
        return res.status(404).json({ error: `No registered devices found for role: ${targetRole}` });
      }
    }

    // Ensure we have a valid dispatch target
    if (targetTokens.length === 0 && !topic) {
      return res.status(400).json({
        error: 'Missing delivery target. Provide token, tokens list, topic, targetUid, or targetRole.',
      });
    }

    // Construct base message payloads
    const notificationPayload = {
      title,
      body,
    };

    if (imageUrl) {
      notificationPayload.imageUrl = imageUrl;
    }

    // Custom GetX routing data
    const dataPayload = {
      click_action: 'FLUTTER_NOTIFICATION_CLICK',
      type: type || 'general',
      route: route || '/notifications',
      ...(data || {}),
    };

    // Platform-specific visual & priority settings
    const androidConfig = {
      priority: 'high',
      notification: {
        sound: 'default',
        clickAction: 'FLUTTER_NOTIFICATION_CLICK',
        channelId: 'high_importance_channel',
      },
    };

    const apnsConfig = {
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
    };

    // 2. Dispatch notifications
    if (topic && targetTokens.length === 0) {
      // Send to FCM Topic (e.g. "admin", "employee", "all")
      const message = {
        topic,
        notification: notificationPayload,
        data: dataPayload,
        android: androidConfig,
        apns: apnsConfig,
      };

      const messageId = await admin.messaging().send(message);
      return res.status(200).json({
        success: true,
        message: `Notification successfully sent to topic: ${topic}`,
        messageId,
      });
    } else if (targetTokens.length === 1) {
      // Send Single Target Device
      const message = {
        token: targetTokens[0],
        notification: notificationPayload,
        data: dataPayload,
        android: androidConfig,
        apns: apnsConfig,
      };

      const messageId = await admin.messaging().send(message);
      return res.status(200).json({
        success: true,
        message: 'Notification successfully sent to single device.',
        messageId,
      });
    } else {
      // Send Multicast in Chunks to Multiple Target Devices
      const messagePayload = {
        notification: notificationPayload,
        data: dataPayload,
        android: androidConfig,
        apns: apnsConfig,
      };

      const result = await sendMulticastInChunks(targetTokens, messagePayload);

      return res.status(200).json({
        success: true,
        message: 'Multicast notifications processed.',
        summary: {
          totalDevices: targetTokens.length,
          successCount: result.successCount,
          failureCount: result.failureCount,
        },
        responses: result.responses,
      });
    }
  } catch (error) {
    console.error('Error sending push notification:', error);
    return res.status(500).json({
      error: 'Internal Server Error',
      details: error.message,
    });
  }
};

