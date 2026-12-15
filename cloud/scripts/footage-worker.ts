/**
 * Entry point for .github/workflows/footage-video.yml:  npx tsx scripts/footage-worker.ts
 * Configuration comes from the environment; see readFootageWorkerConfig().
 */
import { readFootageWorkerConfig, runFootageWorker } from "../src/worker/runFootage";

runFootageWorker(readFootageWorkerConfig())
  .then((result) => {
    console.log(`[footage] Done: ${JSON.stringify(result)}`);
    if (result.done === 0 && result.failed > 0) process.exit(1);
  })
  .catch((error) => {
    console.error(`::error::Footage worker failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
