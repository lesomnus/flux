# Files of messages

How to have flux take images and other files, for who runs it. What a client does is in
the [protocol](protocol.md#files), and how far each number can be off in [limits.md](limits.md).

It takes two things: a place for the bytes, set for the server, and the feature, set for a
board. Without the first no board takes files, whatever it says.

```yaml
boards:
  - id: acme-chat
    features: { files: true }
    files:                   # these are the defaults
      max_bytes: 10485760    # of one file; 5 GiB at most
      max_count: 10          # in one message; 20 at most
      types: ["image/*", "audio/*", "video/*", "application/pdf", "text/plain"]
      upload: users          # or writers, or anyone: who, of those who may write
```

`types` goes by what the sender says a file is. By default only participants that your site
vouched for may upload. **With `upload: anyone` whoever makes up a visitor can fill your
store**, a board that only takes anonymous visitors needs it nevertheless.

## Where the bytes go

| variable | flag | |
| --- | --- | --- |
| `FLUX_FILES` | `-files` | `s3`, `dir`, or empty for no files |
| `FLUX_FILES_URL` | `-files-url` | required: where browsers reach flux, `https://chat.example.com`. Links to files begin with it |
| `FLUX_FILES_TTL` | `-files-ttl` | `1h`: how long a link on a board that is not public lives at most; half of it at least |
| `FLUX_FILES_DIR` | `-files-dir` | with `dir` |
| `FLUX_FILES_S3_URL` | `-files-s3-url` | with `s3`: the URL of the bucket, as flux reaches it |
| `FLUX_FILES_S3_PUBLIC_URL` | `-files-s3-public-url` | the same as browsers reach it, when that is another |
| `FLUX_FILES_S3_REGION` | `-files-s3-region` | `us-east-1` |
| `FLUX_FILES_S3_ACCESS_KEY` | `-files-s3-access-key` | |
| `FLUX_FILES_S3_SECRET_KEY` | none | |

**Give `FLUX_FILES_URL` a host of its own** if you can, one that leads to the same servers
but has no other page on it: `https://files.example.com`. flux sees to it that what somebody
uploaded does not run as a page, and this is a second wall behind that.

### A directory

`FLUX_FILES=dir` is for development and for a single server. Browsers send the bytes to flux,
and get them from it. Several servers need the same directory, on a network file system. Let
a proxy in front take bodies as large as your `max_bytes` (nginx takes 1 MB by default), and
back the directory up with the database.

### A bucket

`FLUX_FILES=s3` is for S3 and what speaks like it. Browsers upload to the bucket on their own and
download from it, after a redirection by flux, so no bytes pass through flux. It is tested
with MinIO; it needs `PUT`, `GET`, `HEAD` and `DELETE` of single objects with URLs signed with AWS
Signature Version 4, and a store that checks a signed `Content-Length`.

The bucket is part of the URL, in the host or in the path, and a prefix may follow:

```sh
FLUX_FILES_S3_URL=https://acme-files.s3.eu-central-1.amazonaws.com  FLUX_FILES_S3_REGION=eu-central-1
FLUX_FILES_S3_URL=http://minio:9000/files/prod                      FLUX_FILES_S3_PUBLIC_URL=https://s3.example.com/files/prod
```

To try it: `docker compose -f deploy/compose.yaml -f deploy/compose.files.yaml up --build`.

1. **Keep the bucket private.** flux signs a URL for each upload and download.
2. **Give the key** `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject` on the objects, and
   `s3:ListBucket` on the bucket: without the last, S3 says "forbidden" of an object that is
   missing, and a message with a file that was not uploaded is answered `unavailable` rather
   than `invalid`. flux tries this when it starts, and logs an error. Only keys that last are
   supported, not the temporary ones of a role.
3. **Allow your sites to upload**, by the CORS rules of the bucket. MinIO allows all by default.

   ```json
   [{ "AllowedOrigins": ["https://www.example.com"], "AllowedMethods": ["PUT", "GET"],
      "AllowedHeaders": ["content-type"], "MaxAgeSeconds": 3600 }]
   ```

4. **Do not have the bucket expire objects by age.** flux does not hear of it, and messages
   would show links to nothing. Set the `retention` of the board instead. If the bucket keeps
   versions, do let it expire the *noncurrent* ones, or nothing that flux deletes is gone.

Objects are named `<board>/<file id>`, so what a board uses can be seen in the store as well.

## When files are removed

| what | when |
| --- | --- |
| its message is redacted, rejected, taken back, or removed by retention, or its room deleted | links stop working at once; the bytes go within a minute |
| no message carries it | a day after it was asked for |
| its sender was [erased](protocol.md#personal-data), or its tenant purged | within a minute, sent or not |

One that is removed within 20 minutes of its asking is removed once more when they are over.
Every server removes files every 30 s, up to 10,000 a turn. When the store does not answer, the
same files are tried again after 5 minutes, for as long as it takes. Watch
`flux_files_removed_total{result="failed"}`.

Bytes may stay behind that flux does not know of: when an upload took so long that it ended
after its file was removed, when the database was restored from a backup, and those of a store
that you no longer use. The names of all that flux knows are in the table `files`; what is in
the bucket, older than a day, and not there, can go. **After restoring a database, files that
were removed since are missing**: their links answer `not_found`.

`retention.max_bytes` does not count files, and there is no limit to what a board stores in all.
[Usage](protocol.md#usage) has the bytes of each board and tenant.

## What flux does not do

- **It does not look for viruses**, nor whether a picture is one you want. Have the bucket
  tell a scanner of each new object, and let that redact the message, or delete the object:
  its link answers with an error of the store then.
- **It does not resize.** A page that shows ten photos loads ten photos. Put an image proxy or a
  CDN that resizes before the links (imgproxy, Cloudflare Images and the like), and have your
  site make its URLs out of `url`. On boards that are not public that proxy must not keep an
  image under a name without its signature.
- **It does not take the place and the time out of photos** (EXIF). Phones write them in. A site
  that cares draws the picture on a canvas before it uploads it, or has the proxy above strip it.
- **It does not check the `type`**, nor, with a bucket, `width` and `height`: they are what the sender
  said. With a directory flux reads the size of a PNG, JPEG, GIF or WebP from the image itself.
- **It does not serve pages.** Images, audio and video of the usual types may show; everything
  else is a download without a type, SVG and PDF too. From a bucket this is told in the URL
  that flux signs. The header `X-Content-Type-Options: nosniff` is flux's on its own answers; whether
  a bucket sends it is up to the bucket, or a CDN before it.
- It does not take uploads in parts, or go on with one that broke off.
