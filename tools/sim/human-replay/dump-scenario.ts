import { readScenario } from './scenario-common'
const ids = process.argv.slice(2)
for (const id of ids) {
  const sc = readScenario(`tmp/scenarios-x185/shoot/s2/${id}.json.gz`)
  console.log(id)
  console.log(JSON.stringify(sc.meta, null, 1))
}
