# Deployed Apps Script versions (regression fixtures)

`Code.api1.gs` — `apps-script/Code.gs` as deployed before manual personal records (API 1,
build 3da1b4a and earlier). `tests/server/records-sync.test.js` runs the current app against it
to make sure records are never treated as saved by a server that doesn't know them, and reach
the sheet once the owner updates Code.gs. Don't edit: it stands for what is deployed today.

`Code.api2.gs` — `apps-script/Code.gs` of v1.0.0 (API 2, with `App_Records`, without
`App_Exercises`). The owner's script runs this version until they update to API 3;
`tests/server/exercises-sync.test.js` checks that exercise settings wait on the phone until then.

`Code.api3.gs` — `apps-script/Code.gs` of v1.0.2 (API 3, with `App_Exercises`, without
`App_Body` / `App_Sleep`). `tests/server/body-sync.test.js` checks that measurements and sleep
wait on the phone until the owner updates to API 4.

`Code.api4.gs` — `apps-script/Code.gs` as installed in the owner's sheet on 19.10.2026 (API 4,
with `App_Body`, `App_Sleep`, `App_HealthLog` and the `ingest` action, without `App_Phases`).
`tests/server/phases-sync.test.js` checks that bulk / cut phases wait on the phone until the owner
updates to API 5, and that «Команды» keep working with it.

`Code.api5.gs` — `apps-script/Code.gs` of v1.2.0 (05f067e, API 5, with `App_Phases`, without
`bw_share` in `App_Exercises` and without the delivery times of «Команды» in the sync answer).
`tests/server/v1.3-sync.test.js` checks that the share of body weight stays on the phone until the
owner updates to API 6 and that the restore check names what that script does not store.
`tests/server/release-1.3.test.js` installs it on a sheet with v1.2.0 data, updates it to the current
`Code.gs` and checks that every cell stays and the nutrition sheets are added.

`Code.api6.gs` — `apps-script/Code.gs` of v1.8.0 (2aff303, API 6, with the nutrition sheets, without
`App_FoodCatalog` / `App_FoodLog` / `App_FoodInbox` and without the nutrition source `diary`).
`tests/server/release-1.9.test.js` installs it on a sheet with v1.8.0 data, updates it to the current
`Code.gs` and checks that every cell stays and the food sheets are added; `tests/server/food-sync.test.js`
checks that it refuses a day summed from the food diary (the app keeps such days until the owner updates).
