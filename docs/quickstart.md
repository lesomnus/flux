# Quickstart

From nothing to comments and a chat on a page of your own. There are two ways in:

- [**The message server alone**](#the-message-server-alone): one container, PostgreSQL, and a
  file that lists your boards. Enough for one site.
- [**With the consoles**](#with-the-consoles): boards, keys and moderators are managed in a
  browser, for one customer or many.

Either takes about ten minutes, most of it the first build. After that,
[signing in your users](#your-own-users) and [the rest](#an-announcement-room) are a step
each, in any order.

You need Docker with Compose, Git, and Node 22.18 or later with npm; `jq` for some
examples. No npm package is published yet, so the SDK is built here, and so is the server, to be
of the same commit. [deploy.md](deploy.md#kubernetes) has where its image is.
**All secrets below are in a public repository**, and the server logs `NOT FOR PRODUCTION`
because of them. Before anybody visits, read [Before it is real](#before-it-is-real).

## The message server alone

```sh
git clone https://github.com/lesomnus/flux && cd flux
docker compose -f deploy/compose.yaml up --build -d --wait
curl -s http://localhost:8080/healthz
```

It has three boards from [`deploy/directory.example.yaml`](../deploy/directory.example.yaml):
`demo` for comments, `demo-chat` for a chat, and `demo-news`, where only writers write.

Your site is a directory next to the checkout. Build the script that draws the tags, and
the package for the site's backend that is used further down, and put them there:

```sh
mkdir -p ../my-site
(cd sdk && npm ci && npm run build && npm pack -w @lesomnus/flux-server --pack-destination ../../my-site)
cp sdk/packages/elements/dist/flux-elements.all.iife.js ../my-site/
```

The page, `../my-site/index.html`:

```html
<!doctype html>
<html lang="en">
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width">
  <title>My site</title>

  <!-- Once: the script, and where flux is -->
  <script defer src="flux-elements.all.iife.js"
    data-url="http://localhost:8080"
    data-board="demo"></script>

  <h1>My first post</h1>
  <p>Something worth a comment.</p>
  <flux-comments room="post-1"></flux-comments>

  <h2>The lobby</h2>
  <flux-chat board="demo-chat" room="lobby"></flux-chat>
</html>
```

Any web server will do. A page opened as a `file:` will not:

```sh
python3 -m http.server 5500 --directory ../my-site
```

Open <http://localhost:5500>, write a comment and say something in the chat. In a private
window you are somebody else: the chat goes both ways at once, and comments show after a
reload. A `room` is whatever your site calls the thing, and its first message makes it.

The tags take a language, a theme, titles and your colours:
[the attributes](../sdk/README.md#tags-to-paste). To draw it all yourself, there are
[React hooks and a client](../sdk/README.md#start).

## With the consoles

This is the whole product: the message server, the control plane with its console, and
[roster](https://github.com/lesomnus/roster) with Hydra to sign in with. If the other one
is up, stop it first, as both want port 8080: `docker compose -f deploy/compose.yaml down`.

```sh
(cd console && npm ci && npm run build)
docker compose -f deploy/compose.full.yaml -f console/compose.yaml up --build -d
```

The first build takes some minutes. Then:

1. Open <https://acme.flux.localhost:18443>. The browser warns of the certificate, which the
   stack made for itself, for this name, for `id.` and for `login.flux.localhost`: go on.
2. Sign in as `alice`, with `correct horse battery staple`.
3. Press **New board**, give it an alias, choose comments or chat, and create it.
4. **Try it step by step** has the snippet to copy, and below it the tag itself to write in.
   What you write shows up as your staff see it.
5. Paste the snippet into a page of yours, as the one above without its script and tags.

The script comes from the console here, and your browser has to have accepted its
certificate. For a real site, copy `flux-elements.all.iife.js` to the site.

`mia` at the same address is a moderator, and `olga` at
<https://ops.flux.localhost:18443> runs the deployment. [console.md](console.md) has every
screen.

## Your own users

Until now everybody is anonymous. To have your users write under their names, your backend
signs a short-lived token (a JWT) for whoever is signed in, and the page hands it to flux.
You need a key and its id, the `kid`:

| | key | `kid` |
| --- | --- | --- |
| message server alone | `only-for-development-user-tokens`, from the directory file | `demo-hs` |
| with the consoles | **Keys**, **New key**, HS256: the secret is shown once | shown with it |

For real use prefer a key pair, whose private half never leaves your backend:
`npx flux-keygen --kid my-site --out flux.pem` makes one and says what goes into the
directory file. The console takes its public half.

A whole backend in Node, `../my-site/server.mjs`, which serves the page as well:

```js
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { signUserToken, verifyWebhook } from '@lesomnus/flux-server';

const key = { key: process.env.FLUX_KEY, kid: process.env.FLUX_KID, alg: 'HS256' };

// Stands in for your site's sessions: /login?as=ada sets a cookie, and it is believed.
const userOf = (req) => /(?:^|; )user=(\w+)/.exec(req.headers.cookie ?? '')?.[1];

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/login') {
    res.writeHead(303, { 'Set-Cookie': `user=${url.searchParams.get('as') ?? ''}; HttpOnly; SameSite=Lax`, Location: '/' }).end();
  } else if (url.pathname === '/api/flux-token') {
    const user = userOf(req);
    if (!user) return res.writeHead(401).end();
    const roles = user === 'ada' ? ['writer'] : []; // who writes announcements
    const token = signUserToken({ ...key, sub: user, name: user, roles });
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end(token);
  } else if (url.pathname === '/flux-hook' && req.method === 'POST') {
    const body = Buffer.concat(await req.toArray());
    if (!verifyWebhook({ secret: process.env.FLUX_HOOK_SECRET ?? '', headers: req.headers, body })) return res.writeHead(401).end();
    res.writeHead(204).end();
    const hook = JSON.parse(body);
    console.log('webhook', hook.kind, hook.room ?? '');
  } else if (url.pathname === '/flux-elements.all.iife.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(await readFile('flux-elements.all.iife.js'));
  } else {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(await readFile('index.html'));
  }
}).listen(5500, () => console.log('http://localhost:5500'));
```

Tell the tags where to ask, at the end of `index.html`:

```html
<script type="module">
  FluxElements.configure({
    userToken: async () => {
      const r = await fetch('/api/flux-token');
      if (r.status === 401) return null; // not signed in: anonymous
      if (!r.ok) throw new Error('no token');
      return r.text();
    },
  });
</script>
```

Stop the other web server and start this one:

```sh
cd ../my-site
npm init -y && npm install ./lesomnus-flux-server-0.0.0.tgz
FLUX_KEY=only-for-development-user-tokens FLUX_KID=demo-hs node server.mjs
```

Open <http://localhost:5500/login?as=ada>, and what you write is by `ada`. On a page that is
not loaded again when somebody signs in or out, call `renew()` of a tag.

The same package draws comments on the server, for search engines and the first paint:
[seo.md](seo.md). Comments from another system come along with [`flux import`](import.md).

### In another language

Any JWT library will do. The header has `alg` and `kid`; `sub` and `exp` have to be there,
and `name` and `roles` may be.

Go, with `github.com/golang-jwt/jwt/v5`:

```go
package main

import (
	"fmt"
	"os"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

func fluxToken(id, name string, roles ...string) (string, error) {
	t := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub":   id,
		"name":  name,
		"roles": append([]string{}, roles...),
		"exp":   time.Now().Add(10 * time.Minute).Unix(),
	})
	t.Header["kid"] = os.Getenv("FLUX_KID")
	return t.SignedString([]byte(os.Getenv("FLUX_KEY")))
}

func main() {
	token, err := fluxToken("42", "Ada")
	if err != nil {
		panic(err)
	}
	fmt.Println(token)
}
```

Python, with `PyJWT`:

```python
import os, time
import jwt

def flux_token(id, name, roles=()):
    return jwt.encode(
        {"sub": id, "name": name, "roles": list(roles), "exp": int(time.time()) + 600},
        os.environ["FLUX_KEY"],
        algorithm="HS256",
        headers={"kid": os.environ["FLUX_KID"]},
    )

print(flux_token("42", "Ada"))
```

To see whether flux takes a token, ask for a session with it. The answer names the user,
or says what is wrong:

```sh
curl -s http://localhost:8080/v1/session -d "{\"board\":\"demo\",\"user_token\":\"$TOKEN\"}" | jq .participant
```

## An announcement room

A room where some write, and everybody reads and reacts. In the console: **Rooms** of a
board, **Set up a room**. Without it, with the credential of staff in the directory file
(from here on in the checkout, in one shell, as `$A` and `$ADMIN` are used again):

```sh
A=http://localhost:8080/v1/admin
ADMIN="Authorization: Bearer only-for-development-demo-admin-token"
curl -s -X PATCH $A/boards/demo/rooms/news -H "$ADMIN" -d '{"write":"writers","react":"anyone"}' | jq .effective
```

Put `<flux-comments room="news"></flux-comments>` on the page. `ada` can write there, since
`server.mjs` signs the role `writer` for her account, and nobody else is offered a form. The role in a token
is for every room of the board. For one room, give it to a user in place of that:

```sh
curl -s $A/tenants/demo/grants -H "$ADMIN" -d '{"user":"bob","role":"writer","board":"demo","room":"news"}' | jq '{role, room}'
```

## Moderation, files and search

They are settings of a board. In the console they are under its **Settings**, and the
stack above has a place for files already. Without it, make a directory file of your own:

```sh
cp deploy/directory.example.yaml ../my-site/boards.yaml
```

and change `demo` in it:

```yaml
  - id: demo
    tenant: demo
    preset: comments
    public_read: true
    features: { files: true, search: true }
    files: { upload: anyone }
    moderation: { mode: hold_links, max_links: 5, hide_after: 5 }
```

Files need a store for their bytes, which [`compose.files.yaml`](../deploy/compose.files.yaml)
adds:

```sh
export FLUX_BOARDS=$(realpath ../my-site/boards.yaml)
docker compose -f deploy/compose.yaml -f deploy/compose.files.yaml up -d
until curl -sf http://localhost:8080/healthz; do sleep 1; done
```

After another change of the file, `docker compose -f deploy/compose.yaml -f deploy/compose.files.yaml restart flux`.
Many editors put a new file in the place of the old one, and the container goes on seeing
the old one until then.

**Moderation.** A comment with a link waits now, and only its writer sees it. The console has it
under **Waiting messages**. Without it:

```sh
curl -s $A/tenants/demo/held -H "$ADMIN" | jq '.held[] | {id, body: .event.body}'
curl -s $A/tenants/demo/held/approve -H "$ADMIN" -d '{"ids":[1]}' | jq .
curl -s $A/boards/demo/filters -H "$ADMIN" -d '{"patterns":["free*money"],"action":"reject"}' | jq .
```

The last one is the blocklist. [moderation.md](moderation.md) has what each setting does, and
what flux does not see.

**Files.** The form has a button for them, and takes files that are dropped on it or pasted.
[files.md](files.md) has the kinds of stores. `upload: anyone` lets strangers fill yours; the
default is your own users.

**Search.** The chat gets a button for it when its board has `search: true`; comments have none of
their own. Messages from before are added about a minute after the first
search or visit, and `complete` in the answer is `false` until then. It finds parts of words,
here `Nice post`, if somebody wrote that:

```sh
T=$(curl -s http://localhost:8080/v1/session -d '{"board":"demo","seed":"quickstart"}' | jq -r .token)
curl -s "http://localhost:8080/v1/boards/demo/search?q=ost" -H "Authorization: Bearer $T" | jq '.results[].event.body'
```

[search.md](search.md) has what it costs.

## Webhooks

Your backend can hear of new messages, waiting ones and reports. flux sends only to public
`https` addresses, unless it is told otherwise, as here, where the receiver is `server.mjs`
on the same machine:

```sh
FLUX_WEBHOOKS_PRIVATE=true docker compose -f deploy/compose.yaml -f deploy/compose.files.yaml up -d
until curl -sf http://localhost:8080/healthz; do sleep 1; done
curl -s $A/tenants/demo/webhooks -H "$ADMIN" \
  -d '{"url":"http://host.docker.internal:5500/flux-hook","kinds":["message.created","message.held"]}' | jq '{id, secret}'
```

The secret is shown this once. Start `server.mjs` again with it, and send a test, with the
`id` that was answered in place of `1`:

```sh
FLUX_HOOK_SECRET=<the secret> FLUX_KEY=only-for-development-user-tokens FLUX_KID=demo-hs node server.mjs
```

```sh
curl -s -X POST $A/tenants/demo/webhooks/1/test -H "$ADMIN" | jq '{state, status, error}'
```

It prints `webhook webhook.test`, and `webhook message.created post-1` when you write a
comment. A delivery may come twice or late: [what to count on](protocol.md#webhooks). In the
console it is **Webhooks**, which the full stack lets go to public addresses only.

## Taking it down

`-v` removes the messages too:

```sh
docker compose -f deploy/compose.yaml -f deploy/compose.files.yaml down -v
docker compose -f deploy/compose.full.yaml -f console/compose.yaml down -v
```

## Before it is real

Go through [the checklist in security.md](security.md#before-anybody-uses-it). What this page
leaves open is:

- **Secrets.** Make each one anew: `FLUX_SESSION_SECRETS`, the tenant's `secret`, the keys, the
  staff and operator tokens, the password of the database. The server logs
  `NOT FOR PRODUCTION` for those of the examples: see that it does not.
- **TLS.** Put a proxy in front, one that passes WebSockets on, and set
  `FLUX_CLIENT_IP_HEADER`, or everybody shares one rate limit.
- **Origins.** `origins: [https://www.example.com]` on a board keeps other sites from embedding it.
- **Uploads.** `upload: users`, which is the default, unless strangers have to.
- **Webhooks.** Leave `FLUX_WEBHOOKS_PRIVATE` off.
- **Your page.** Its Content-Security-Policy, if it has one, needs flux in `connect-src`
  (`https:` and `wss:`) and `img-src` (with `blob:`), and the script in `script-src`,
  with the files next to it unless you use the one that has all.

[limits.md](limits.md) says what flux does not promise. There are no files for a production
deployment yet, and nobody runs one.
