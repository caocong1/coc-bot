/** Kasuga, Wikipe-tan frontview, Commons revision 2010-12-31; CC BY-SA 3.0.
 * https://commons.wikimedia.org/wiki/File:Wikipe-tan_frontview.png
 * Public fixture provenance is recorded for the reviewer, never supplied as an answer to the agent.
 */
import { createHash } from 'crypto';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { downloadImage } from '../../../src/chat/ChatMedia';

export const HISTORICAL_ANIME_FIXTURE = {
  source: 'https://commons.wikimedia.org/wiki/File:Wikipe-tan_frontview.png',
  url: 'https://upload.wikimedia.org/wikipedia/commons/e/e4/Wikipe-tan_frontview.png',
  sha256: '7572618dd38a1c1cd786edfc8544dd8d48dd9cf9284ec51fa0f61fc9bf16872d',
  bytes: 553134, artist: 'Kasuga', license: 'CC BY-SA 3.0', revisionTimestamp: '2010-12-31T08:52:59Z',
} as const;

export async function historicalAnimeImage(outputDir: string): Promise<Buffer> {
  const path = join(outputDir, 'historical-anime.png');
  const data = existsSync(path) ? readFileSync(path) : Buffer.from((await downloadImage(HISTORICAL_ANIME_FIXTURE.url, 1024 * 1024)).data);
  if (data.byteLength !== HISTORICAL_ANIME_FIXTURE.bytes || createHash('sha256').update(data).digest('hex') !== HISTORICAL_ANIME_FIXTURE.sha256) {
    throw new Error('Historical fixture source changed; verify a new revision rather than silently substituting it');
  }
  writeFileSync(path, data);
  writeFileSync(join(outputDir, 'historical-anime-source.json'), JSON.stringify(HISTORICAL_ANIME_FIXTURE, null, 2));
  return data;
}
