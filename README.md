# STEPZ Push Notification Vercel Service

A highly optimized Node.js Vercel Serverless Function package to securely send Firebase Cloud Messages (FCM v1) to Android and iOS devices, with dynamic route navigation parameters and direct Firestore device token lookups.

---

## 1. Vercel Deployment Instructions

### Option A: Deploy via GitHub / GitLab (Recommended)
1. Push this folder (`vercel-notification-service`) or      the entire project to a private Git repository.
2. Log in to your [Vercel Dashboard](https://vercel.com).
3. Click **Add New** > **Project** and import your Git repository.
4. If deploying from a subfolder, select `vercel-notification-service` as the **Root Directory**.
5. Set up the **Environment Variables** (see below).
6. Click **Deploy**.

### Option B: Deploy via Vercel CLI
1. Install Vercel CLI:
   ```bash
   npm install -g vercel
   ```
2. Navigate to this directory in your terminal:
   ```bash
   cd vercel-notification-service
   ```
3. Deploy directly:
   ```bash
   vercel
   ```

---

## 2. Environment Variables Configuration

In your Vercel Project settings, add the following three environment variables:

| Variable Name | Description | Example Value |
| --- | --- | --- |
| `FIREBASE_PROJECT_ID` | Your Firebase Project ID | `stepz-attendance` |
| `FIREBASE_CLIENT_EMAIL` | Firebase Service Account Client Email | `firebase-adminsdk-xxxxx@stepz.iam.gserviceaccount.com` |
| `FIREBASE_PRIVATE_KEY` | Firebase Service Account Private Key (include quotes & newlines) | `-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDh...\n-----END PRIVATE KEY-----\n` |

> **Note on Private Key**: Make sure to paste the entire private key including `-----BEGIN PRIVATE KEY-----` and `-----END PRIVATE KEY-----`. The Vercel function will automatically handle formatting and replacing escaped `\n` characters.

---

## 3. API Usage Documentation

### Endpoint 1: Send Push Notification
`POST /api/send`

#### Request Body Schema Mappings

##### 1. Send by Role (Direct Firestore Lookup)
Query Firestore users matching the role and send to all their active device tokens:
```json
{
  "targetRole": "admin",  // Options: "admin", "employee", "all"
  "title": "New Regularization Request 📝",
  "body": "Marcus Wade submitted a checkout regularization request.",
  "type": "regularization_request",
  "route": "/admin/attendance-requests"
}
```

##### 2. Send by Specific User (Direct Firestore Lookup)
Retrieve the target user's active device token from Firestore:
```json
{
  "targetUid": "USER_DOCUMENT_UID",
  "title": "Shift Regularized ✅",
  "body": "Your regularization request for Oct 24, 2023 has been approved.",
  "type": "regularization_approved",
  "route": "/employee/attendance-regularization"
}
```

##### 3. Send by Topic Subscription
```json
{
  "topic": "all_employees",
  "title": "Office Holiday 🏖",
  "body": "Tomorrow is a public holiday. Office will remain closed.",
  "type": "broadcast",
  "route": "/employee/holiday-calendar"
}
```

##### 4. Send by Explicit Device Tokens
```json
{
  "tokens": [
    "FCM_TOKEN_1",
    "FCM_TOKEN_2"
  ],
  "title": "Direct Push alert 🔔",
  "body": "System maintenance in 10 minutes.",
  "type": "general",
  "route": "/notifications"
}
```

---

### Endpoint 2: Subscribe Devices to a Topic
`POST /api/subscribe`

Supports direct token subscription, role-based database subscriptions, and a global sync mechanism to register all Firestore user tokens to default topics.

#### 1. Global Synchronize Action (Recommended Initial Setup)
Query all users in Cloud Firestore, extract their active FCM tokens, categorize them, and subscribe them to their respective default topics (`all`, `admin`, `employee`) in parallel chunked batches:
```json
{
  "action": "sync_all"
}
```

##### Response:
```json
{
  "success": true,
  "message": "Successfully synchronized all Firestore devices to default topics.",
  "summary": {
    "totalScannedUsers": 5,
    "subscribedToAll": 3,
    "subscribedToAdmin": 1,
    "subscribedToEmployee": 2
  },
  "details": {
    "all": { "successCount": 3, "failureCount": 0, "errors": [] },
    "admin": { "successCount": 1, "failureCount": 0, "errors": [] },
    "employee": { "successCount": 2, "failureCount": 0, "errors": [] }
  }
}
```

#### 2. Role-Based Batch Subscription
Query Firestore for all users matching a role and subscribe them to a custom topic:
```json
{
  "targetRole": "employee",  // Options: "admin", "employee", "all"
  "topic": "announcements"
}
```

#### 3. Direct Device Tokens Subscription
```json
{
  "tokens": [
    "FCM_TOKEN_1",
    "FCM_TOKEN_2"
  ],
  "topic": "marketing_campaigns"
}
```
*(You can also pass a single token as `"token": "FCM_TOKEN_1"`).*

---

## 4. API Limitations & Bulk Handling Constraints

To avoid standard FCM payload limits, this service automatically handles bulk operations under the hood:
- **Multicast Send Chunking**: When targeting multiple devices directly via tokens, the FCM limit is 500 tokens per API call. This service automatically splits the tokens into batches of 500 and sends them concurrently.
- **Subscription Sync Chunking**: The FCM limit is 1,000 device tokens per subscription call. This service chunks and subscribes devices in groups of 1,000.
- **Local Diagnostics**: A `test_fcm_functions.js` helper script is included to mock requests and test your Firestore connection locally before deploying to Vercel. Run `node test_fcm_functions.js` inside this folder.

