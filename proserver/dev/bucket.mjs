// Run inside the Pro server's container by scripts/pro.sh, which pipes it in:
//     node --input-type=module - <endpoint> < bucket.mjs
// Waits for a dev S3 server, and puts a bucket with a few files on it.
import { CreateBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'

const endpoint = process.argv[2]
const client = new S3Client({
  endpoint,
  region: 'us-east-1',
  forcePathStyle: true,
  maxAttempts: 1,
  credentials: { accessKeyId: process.env.DEV_S3_KEY, secretAccessKey: process.env.DEV_S3_SECRET },
})
const Bucket = 'beanweb'
for (let tries = 0; ; tries++) {
  try {
    await client.send(new CreateBucketCommand({ Bucket }))
    break
  } catch (err) {
    if (err.name === 'BucketAlreadyOwnedByYou') break
    if (tries === 60) throw err
    await new Promise((done) => setTimeout(done, 500))
  }
}
const files = {
  'readme.txt': `This is a file on ${endpoint}.\n`,
  'reports/2026/q4.txt': 'Beans sold: 1,204\n',
  'programs/hello.bas': '10 PRINT "HELLO FROM A BUCKET"\n',
  // Not text, so only for downloading.
  'pictures/dot.png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
}
for (const [Key, Body] of Object.entries(files)) await client.send(new PutObjectCommand({ Bucket, Key, Body }))
