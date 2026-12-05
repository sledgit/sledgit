import { main } from "../worker.js";
main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(String(e?.message ?? e).split("\n")[0]); process.exit(1); });
