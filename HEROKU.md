# Deploy Nutterx Hosting to Heroku

Nutterx Hosting runs as one Heroku web process: Express serves the API and the
Vite-built frontend from the same origin. Heroku supplies the listening `PORT`.

## Requirements

- A Heroku app with the Node.js buildpack.
- The Heroku Cedar buildpack system, with `heroku-community/apt` before
  `heroku/nodejs`. Nutterx needs Git at runtime to clone customer repositories.
- A MongoDB deployment reachable from Heroku. Set its connection URI as
  `MONGODB_URI` in Heroku Config Vars.
- The repository root pushed to Heroku; do not deploy an individual workspace
  package as the app root.

## Configure the app

The root `pnpm-lock.yaml` and `packageManager` field select the pinned pnpm
version. Heroku runs the targeted `heroku-build` script to compile the API,
build shared library declarations, and create the frontend assets. The root
`Procfile` starts the API, which also serves the frontend and handles SPA routes.

Add the Apt buildpack before deploying so `Aptfile` installs Git into the
runtime dyno:

```sh
heroku buildpacks:add --index 1 heroku-community/apt --app YOUR_APP_NAME
heroku buildpacks --app YOUR_APP_NAME
```

Confirm the list has `heroku-community/apt` first and `heroku/nodejs` last.
The Apt buildpack reads the root `Aptfile`; redeploy after adding it.

Set the runtime variables in Heroku:

- `NODE_ENV=production`
- `APPS_DIR=/tmp/nutterx-apps`
- `MONGODB_URI` (MongoDB connection URI; configure it as a secret)
- `JWT_SECRET`
- `JWT_REFRESH_SECRET`
- `ENCRYPTION_KEY`

Generate three independent secrets locally and set them with the Heroku CLI; do
not commit them to Git:

```sh
heroku config:set JWT_SECRET="$(openssl rand -hex 32)" --app YOUR_APP_NAME
heroku config:set JWT_REFRESH_SECRET="$(openssl rand -hex 32)" --app YOUR_APP_NAME
heroku config:set ENCRYPTION_KEY="$(openssl rand -hex 32)" --app YOUR_APP_NAME
heroku config:set NODE_ENV=production APPS_DIR=/tmp/nutterx-apps --app YOUR_APP_NAME
```

Keep `ENCRYPTION_KEY` stable. Existing encrypted environment values cannot be
read if this key changes. If the first attempt to save app variables failed
because this setting was missing, set it once, then retry saving those values
from the app's Settings & Env page.

`ADMIN_USERNAME` and `ADMIN_KEY` are optional. Set both if you need the admin
login; otherwise admin access remains disabled. User sign-up and deployment
management do not require them.

## Deploy

After creating the Heroku app and setting its config vars, add its Git remote
and push the repository root:

```sh
heroku git:remote --app YOUR_APP_NAME
git push heroku HEAD:main
```

Check the build and startup logs with `heroku logs --tail --app YOUR_APP_NAME`.
The API health endpoint is `/api/healthz`.

Mongoose models create the MongoDB collections and indexes used by the API.
The existing PostgreSQL database is not modified, and its records are not
copied into MongoDB. Heroku's filesystem is ephemeral, so repository clones
under `APPS_DIR` are recreated when the dyno restarts. This prepares the code
for Heroku; it does not create a Heroku app or migrate existing database data.

Heroku exposes the web dyno's `PORT`, not the extra ports used by processes
started for customer apps. The Nutterx dashboard and API run on Heroku, but
those child apps do not receive public URLs from this setup. Public customer
app previews need a reverse-proxy route or separate Heroku apps.
