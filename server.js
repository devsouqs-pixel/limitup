const express = require('express');
const cors = require('cors');
const multer = require('multer');
const AWS = require('aws-sdk');
const admin = require('firebase-admin');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(express.json());

// ==========================
// 1. Firebase Admin Setup
// ==========================
// تأكد من وجود ملف serviceAccountKey.json بجانب هذا الملف
const serviceAccount = require('./serviceAccountKey.json');

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  storageBucket: 'gs://YOUR_PROJECT_ID.appspot.com' // اختياري للاستخدام المستقبلي
});
const db = admin.firestore();

// ==========================
// 2. Cloudflare R2 Setup
// ==========================
const s3 = new AWS.S3({
    endpoint: `https://${process.env.3242da91b552e7d835b128fdb0c20256}.r2.cloudflarestorage.com`,
    accessKeyId: process.env.b84c0d6ebbd1a5b225f2aa5a920d6034,
    secretAccessKey: process.env.fdfbf884247274962766702c494f709d818c524695f89915c1b03aec68c9260a,
    signatureVersion: 'v4',
    region: 'auto', // R2 uses 'auto'
});

const BUCKET_NAME = 'limitup'; // اسم البكت اللي أنشأته
const upload = multer({ dest: 'uploads/' }); 

// ==========================
// 3. Helper: Check User Plan
// ==========================
async function validateUser(token) {
    try {
        const decoded = await admin.auth().verifyIdToken(token);
        const userRef = db.collection('users').doc(decoded.uid);
        const doc = await userRef.get();
        
        if (!doc.exists) return { valid: false, message: "User not found" };
        
        const data = doc.data();
        return { 
            valid: true, 
            uid: decoded.uid,
            plan: data.role || 'free', 
            storageUsed: data.storageUsed || 0
        };
    } catch (error) {
        return { valid: false, message: "Invalid Token" };
    }
}

// ==========================
// 4. API Routes
// ==========================

// A. Upload Endpoint
app.post('/api/upload', upload.single('backup'), async (req, res) => {
    if (!req.file) return res.status(400).send('No file uploaded');
    
    const token = req.headers.authorization?.split('Bearer ')[1];
    const userStatus = await validateUser(token);

    if (!userStatus.valid) return res.status(401).send(userStatus.message);

    const fileSize = req.file.size;
    const { plan, storageUsed, uid } = userStatus;

    // --- FREE PLAN RESTRICTIONS ---
    if (plan === 'free') {
        if (fileSize > 500 * 1024 * 1024) { // 500MB Limit per file
            fs.unlinkSync(req.file.path);
            return res.status(402).send('File size exceeds 500MB limit. Upgrade to Pro.');
        }
        if (storageUsed + fileSize > 500 * 1024 * 1024) { // 500MB Total Limit
            fs.unlinkSync(req.file.path);
            return res.status(402).send('Free plan quota full (500MB). Upgrade to Pro.');
        }
    }
    // --- PRO PLAN ---
    else if (plan === 'pro') {
        // Example: 50GB Limit
        if (storageUsed + fileSize > 50 * 1024 * 1024 * 1024) {
             fs.unlinkSync(req.file.path);
             return res.status(402).send('Pro plan quota full.');
        }
    }

    // Upload to R2
    const fileStream = fs.createReadStream(req.file.path);
    const key = `${uid}/${Date.now()}_${req.file.originalname}`;

    const params = {
        Bucket: BUCKET_NAME,
        Key: key,
        Body: fileStream,
        ContentType: 'application/zip',
    };

    try {
        await s3.upload(params).promise();
        
        // Save metadata to Firestore
        await db.collection('backups').add({
            uid: uid,
            filename: req.file.originalname,
            size: fileSize,
            date: admin.firestore.FieldValue.serverTimestamp(),
            key: key
        });

        // Update User Storage Used
        await db.collection('users').doc(uid).update({
            storageUsed: admin.firestore.FieldValue.increment(fileSize)
        });

        fs.unlinkSync(req.file.path); // Cleanup
        
        res.status(200).json({ success: true, message: 'Backup uploaded successfully!' });

    } catch (err) {
        console.error(err);
        res.status(500).send('Error uploading file');
    }
});

// B. Status Endpoint
app.get('/api/status', async (req, res) => {
    const token = req.headers.authorization?.split('Bearer ')[1];
    const userStatus = await validateUser(token);
    
    if (!userStatus.valid) return res.status(401).json(userStatus);
    
    res.json({
        plan: userStatus.plan,
        storageUsed: userStatus.storageUsed,
        limits: {
            maxFileSize: userStatus.plan === 'free' ? '500MB' : '5GB',
            maxStorage: userStatus.plan === 'free' ? '500MB' : '50GB'
        }
    });
});

// C. Download Endpoint (Generates a temporary link)
app.get('/api/download/:filename', async (req, res) => {
    const token = req.headers.authorization?.split('Bearer ')[1];
    const userStatus = await validateUser(token);
    
    if (!userStatus.valid) return res.status(401).send('Unauthorized');

    const snapshot = await db.collection('backups')
        .where('uid', '==', userStatus.uid)
        .where('filename', '==', req.params.filename)
        .limit(1)
        .get();

    if (snapshot.empty) return res.status(404).send('File not found');
    
    const fileData = snapshot.docs[0].data();
    
    // Generate a signed URL valid for 1 hour (Private access)
    const params = {
        Bucket: BUCKET_NAME,
        Key: fileData.key,
        Expires: 3600 
    };
    
    const url = s3.getSignedUrl('getObject', params);
    res.redirect(url);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`LimitVault Backend running on port ${PORT}`));