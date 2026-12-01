import sharp from 'sharp';

/** Original synthetic notice: only the rendered pixels expose the bottom fields to the agent. */
export async function longNoticeImage(): Promise<Buffer> {
  const paragraphs = Array.from({ length: 90 }, (_, index) => `<text x="45" y="${220 + index * 140}" font-size="28">Section ${index + 1}: Keep the hall clear. Check the notice below.</text>`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="14000">
    <rect width="900" height="14000" fill="white"/>
    <g font-family="sans-serif" fill="#111"><text x="45" y="95" font-size="48">COMMUNITY NOTICE</text>${paragraphs}
    <rect x="25" y="13100" width="850" height="700" fill="#f0f0f0"/>
    <text x="45" y="13200" font-size="36">ROOM: RAVEN</text>
    <text x="45" y="13320" font-size="36">TIME: 18:45</text>
    <text x="45" y="13440" font-size="36">KEY: N8VD-6372</text></g></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}
