// Print the API's route contract in extract.py's form, for
// cloudflare/contract/diff.py: npm run --silent contract:routes > worker-api.json
import { routeContract } from "../src/api/routes";

console.log(JSON.stringify({ routes: routeContract(), source: { label: "cloudflare/webwhen route table" } }));
