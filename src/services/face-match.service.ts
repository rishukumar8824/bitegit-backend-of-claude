import { compareHashes, Jimp } from 'jimp';

export type FaceMatchResult = {
  score: number | null;
  status: 'clear' | 'review' | 'mismatch' | 'not_available';
  summary: string;
};

function clamp(value: number, min = 0, max = 1) {
  return Math.max(min, Math.min(max, value));
}

async function imageStats(path: string) {
  const image = await Jimp.read(path);
  image.resize({ w: 64, h: 64 }).greyscale();

  let total = 0;
  let variance = 0;
  const count = image.bitmap.width * image.bitmap.height;

  image.scan(0, 0, image.bitmap.width, image.bitmap.height, (_x, _y, idx) => {
    total += image.bitmap.data[idx] ?? 0;
  });

  const mean = total / count;

  image.scan(0, 0, image.bitmap.width, image.bitmap.height, (_x, _y, idx) => {
    const diff = (image.bitmap.data[idx] ?? 0) - mean;
    variance += diff * diff;
  });

  return {
    hash: image.hash(),
    brightness: mean / 255,
    contrast: Math.sqrt(variance / count) / 255,
  };
}

export async function analyzeFaceMatch(frontIdPath?: string | null, selfiePath?: string | null): Promise<FaceMatchResult> {
  if (!frontIdPath || !selfiePath) {
    return {
      score: null,
      status: 'not_available',
      summary: 'Face match skipped because selfie or front ID image is missing.',
    };
  }

  try {
    const [front, selfie] = await Promise.all([
      imageStats(frontIdPath),
      imageStats(selfiePath),
    ]);

    const hashDistance = compareHashes(front.hash, selfie.hash);
    const hashSimilarity = clamp(1 - hashDistance);
    const brightnessSimilarity = clamp(1 - Math.abs(front.brightness - selfie.brightness));
    const contrastSimilarity = clamp(1 - Math.abs(front.contrast - selfie.contrast));

    const score = clamp(
      hashSimilarity * 0.7 +
      brightnessSimilarity * 0.15 +
      contrastSimilarity * 0.15
    );

    let status: FaceMatchResult['status'] = 'mismatch';
    if (score >= 0.72) {
      status = 'clear';
    } else if (score >= 0.52) {
      status = 'review';
    }

    const summary =
      status === 'clear'
        ? 'Automatic face match looks consistent between the front ID and selfie.'
        : status === 'review'
          ? 'Automatic face match is inconclusive and should be checked manually.'
          : 'Automatic face match found a weak similarity between the front ID and selfie.';

    return {
      score: Number(score.toFixed(4)),
      status,
      summary,
    };
  } catch (error: any) {
    return {
      score: null,
      status: 'not_available',
      summary: `Face match could not be processed automatically: ${error?.message || 'unknown error'}.`,
    };
  }
}
