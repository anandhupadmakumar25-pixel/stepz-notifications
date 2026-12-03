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
      console.log('Firebase Admin SDK initialized using local service account file.');
    } catch (e) {
      console.error('Failed to load local service account file:', e);
    }
  } else {
    const projectId = process.env.FIREBASE_PROJECT_ID;
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    let privateKey = process.env.FIREBASE_PRIVATE_KEY;

    if (projectId && clientEmail && privateKey) {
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
      console.log('Firebase Admin SDK initialized using environment variables.');
    }
  }
}

/**
 * Helper to subscribe tokens to a topic in chunks of 1000 (FCM API limitation)
 */
async function subscribeTokensInChunks(tokens, topic) {
  const chunkSize = 1000;
  let successCount = 0;
  let failureCount = 0;
  const errors = [];

  for (let i = 0; i < tokens.length; i += chunkSize) {
    const chunk = tokens.slice(i, i + chunkSize);
    try {
      const response = await admin.messaging().subscribeToTopic(chunk, topic);
      successCount += response.successCount;
      failureCount += response.failureCount;
      
      if (response.errors && response.errors.length > 0) {
        response.errors.forEach(err => {
          errors.push({
            token: chunk[err.index],
            error: err.error.message,
          });
        });
      }
    } catch (e) {
      console.error(`Failed to subscribe token chunk to topic ${topic}:`, e);
      failureCount += chunk.length;
      errors.push({
        error: e.message,
        chunkSize: chunk.length,
      });
    }
  }

  return { successCount, failureCount, errors };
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

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed. Use POST.' });
  }

  const { token, tokens, topic, targetRole, action } = req.body;

  try {
    // 1. Global Sync Action: Automatically sync all users in Firestore to default topics (all, admin, employee)
    if (action === 'sync_all' || action === 'subscribe_all') {
      const usersSnapshot = await getFirestore('default').collection('users').get();
      const adminTokens = [];
      const employeeTokens = [];
      const allTokens = [];

      usersSnapshot.forEach(doc => {
        const userData = doc.data();
        const fcmToken = userData.fcmToken;
        if (fcmToken && typeof fcmToken === 'string' && fcmToken.trim().length > 0) {
          const cleanToken = fcmToken.trim();
          allTokens.push(cleanToken);

          const role = (userData.role || 'employee').toLowerCase().trim();
          if (role === 'admin') {
            adminTokens.push(cleanToken);
          } else {
            employeeTokens.push(cleanToken);
          }
        }
      });

      if (allTokens.length === 0) {
        return res.status(200).json({
          success: true,
          message: 'Synchronization finished: No user FCM tokens found in Firestore.',
          results: { all: 0, admin: 0, employee: 0 }
        });
      }

      // Perform subscriptions
      const [allResult, adminResult, employeeResult] = await Promise.all([
        subscribeTokensInChunks(allTokens, 'all'),
        adminTokens.length > 0 ? subscribeTokensInChunks(adminTokens, 'admin') : { successCount: 0, failureCount: 0, errors: [] },
        employeeTokens.length > 0 ? subscribeTokensInChunks(employeeTokens, 'employee') : { successCount: 0, failureCount: 0, errors: [] }
      ]);

      return res.status(200).json({
        success: true,
        message: 'Successfully synchronized all Firestore devices to default topics.',
        summary: {
          totalScannedUsers: usersSnapshot.size,
          subscribedToAll: allResult.successCount,
          subscribedToAdmin: adminResult.successCount,
          subscribedToEmployee: employeeResult.successCount
        },
        details: {
          all: allResult,
          admin: adminResult,
          employee: employeeResult
        }
      });
    }

    // 2. Role-Based Subscription: Query Firestore users of a specific role and subscribe to a topic
    if (targetRole && topic) {
      const usersRef = getFirestore('default').collection('users');
      let snapshot;
      const roleQuery = targetRole.toLowerCase().trim();

      if (roleQuery === 'all') {
        snapshot = await usersRef.get();
      } else {
        snapshot = await usersRef.where('role', '==', roleQuery).get();
      }

      const roleTokens = [];
      snapshot.forEach(doc => {
        const userData = doc.data();
        const fcmToken = userData.fcmToken;
        if (fcmToken && typeof fcmToken === 'string' && fcmToken.trim().length > 0) {
          roleTokens.push(fcmToken.trim());
        }
      });

      if (roleTokens.length === 0) {
        return res.status(404).json({
          error: `No registered devices found for role: ${targetRole} to subscribe to ${topic}.`
        });
      }

      const result = await subscribeTokensInChunks(roleTokens, topic);
      return res.status(200).json({
        success: true,
        message: `Successfully subscribed role "${targetRole}" devices to topic "${topic}".`,
        ...result
      });
    }

    // 3. Direct Subscription: Subscribe provided token(s) to a topic
    if (!topic) {
      return res.status(400).json({ error: 'Missing topic parameter.' });
    }

    let registrationTokens = [];
    if (token) {
      registrationTokens.push(token);
    } else if (tokens && Array.isArray(tokens)) {
      registrationTokens = tokens;
    }

    if (registrationTokens.length === 0) {
      return res.status(400).json({
        error: 'Missing registration target. Provide token, tokens, targetRole, or a synchronization action.'
      });
    }

    const result = await subscribeTokensInChunks(registrationTokens, topic);
    return res.status(200).json({
      success: true,
      message: `Successfully processed subscriptions for topic: ${topic}`,
      ...result
    });

  } catch (error) {
    console.error('Error processing subscription:', error);
    return res.status(500).json({
      error: 'Internal Server Error',
      details: error.message,
    });
  }
};

