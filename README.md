# MP4 Proxy Worker

The proxy functionality in this Cloudflare Worker has been disabled. All requests return `410 Gone` and no longer contact upstream URLs or rewrite media playlists.

To deploy the disabled Worker, run:

```bash
npm install
npm run deploy
```

Deploying this change updates the configured Worker. It does not delete the Cloudflare Worker or its routes from the Cloudflare account.
