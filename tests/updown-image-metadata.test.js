// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { stripImageMetadata } = require('../src/updown/image-metadata');
const registerUpdownRoutes = require('../src/routes/updown-routes');
const { screenshotPng, pngChunk } = require('./helpers/screenshot-image-fixtures');
const { createFakeApp, createRes } = require('./helpers/route-harness');

// Small generated images with real compressed pixels.
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z', 'base64');
const simpleWebp = Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvAUAAAAcQ9Y/+ByKi/wEA', 'base64');
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const metadata = Buffer.from('synthetic location');

/** @param {number} marker @param {Buffer} data */
function jpegSegment(marker, data) {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([header, data]);
}

/** @param {string} type @param {Buffer} data */
function riffChunk(type, data) {
  const chunk = Buffer.alloc(8 + data.length + (data.length % 2));
  chunk.write(type, 0, 'ascii');
  chunk.writeUInt32LE(data.length, 4);
  data.copy(chunk, 8);
  return chunk;
}

/** @param {...Buffer} chunks */
function webp(...chunks) {
  const image = Buffer.concat([simpleWebp.subarray(0, 12), ...chunks]);
  image.writeUInt32LE(image.length - 8, 4);
  return image;
}

const webpPixels = simpleWebp.subarray(12);
const webpFlags = Buffer.from([0x2c, 0, 0, 0, 1, 0, 0, 1, 0, 0]);
const cleanWebpFlags = Buffer.from(webpFlags);
cleanWebpFlags[0] = 0;

/** @param {string} identifier */
function gifApplication(identifier) {
  return Buffer.concat([
    Buffer.from([0x21, 0xff, 11]), Buffer.from(identifier),
    Buffer.from([metadata.length]), metadata, Buffer.from([0]),
  ]);
}

const fixtures = [
  {
    type: 'image/png',
    source: Buffer.concat([
      screenshotPng.subarray(0, 33),
      ...['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME', 'iCCP', 'prIV'].map(type => pngChunk(type, metadata)),
      screenshotPng.subarray(33),
    ]),
    expected: screenshotPng,
  }, {
    type: 'image/jpeg',
    source: Buffer.concat([
      jpeg.subarray(0, 20),
      ...[0xe1, 0xe2, 0xed, 0xfe, 0xe5].map(marker => jpegSegment(marker, metadata)),
      jpeg.subarray(20),
    ]),
    expected: jpeg,
  }, {
    type: 'image/webp',
    source: webp(
      riffChunk('VP8X', webpFlags), riffChunk('ICCP', metadata), webpPixels,
      riffChunk('EXIF', metadata), riffChunk('XMP ', metadata), riffChunk('PRIV', metadata),
    ),
    expected: webp(riffChunk('VP8X', cleanWebpFlags), webpPixels),
  }, {
    type: 'image/gif',
    source: Buffer.concat([
      gif.subarray(0, 19),
      Buffer.from([0x21, 0xfe, metadata.length]), metadata, Buffer.from([0]),
      gifApplication('XMP DataXMP'), gifApplication('PRIVATEEXIF'),
      gif.subarray(19),
    ]),
    expected: gif,
  },
];

describe('stripImageMetadata', () => {
  for (const { type, source, expected } of fixtures) {
    it(`strips ${type} metadata and preserves its compressed pixels`, () => {
      assert.deepEqual(stripImageMetadata(source, type), { ok: true, imageBuffer: expected, mediaType: type });
      assert.equal(stripImageMetadata(source.subarray(0, -1), type).ok, false, 'truncated container');
      assert.equal(stripImageMetadata(Buffer.concat([source, metadata]), type).ok, false, 'trailing data');
    });
  }

  it('keeps rendering information while removing a JFIF thumbnail', () => {
    const jfif = jpeg.subarray(6, 20);
    const thumbnail = jpegSegment(0xe0, Buffer.concat([jfif.subarray(0, -2), Buffer.from([1, 1, 255, 0, 0])]));
    const result = stripImageMetadata(Buffer.concat([jpeg.subarray(0, 2), thumbnail, jpeg.subarray(20)]), 'image/jpeg');
    assert.deepEqual(result.imageBuffer, jpeg);
  });

  it('removes frame-level WebP metadata and updates the animation sizes', () => {
    const animationFlags = Buffer.from(webpFlags);
    animationFlags[0] = 0x02;
    const frameHeader = Buffer.from('00000000000001000001000064000000', 'hex');
    const header = [riffChunk('VP8X', animationFlags), riffChunk('ANIM', Buffer.alloc(6))];
    const dirtyFrame = riffChunk('ANMF', Buffer.concat([frameHeader, webpPixels, riffChunk('PRIV', metadata)]));
    const cleanFrame = riffChunk('ANMF', Buffer.concat([frameHeader, webpPixels]));
    assert.deepEqual(stripImageMetadata(webp(...header, dirtyFrame), 'image/webp').imageBuffer, webp(...header, cleanFrame));
  });
});

/** @param {Buffer} image @param {string} type */
async function analyze(image, type) {
  const app = createFakeApp();
  const outbound = [];
  registerUpdownRoutes(app, {
    updownService: {},
    DATA_DIR: '/synthetic-unused',
    readJSON: () => ({ providers: { fixture: {
      type: 'api', enabled: true, endpoint: 'https://vision.example.test/v1', defaultModel: 'fixture',
    } } }),
    fetchImpl: async (_url, options) => {
      outbound.push(JSON.parse(options.body).messages[0].content.find(item => item.type === 'image_url').image_url.url);
      return Response.json({ choices: [{ message: { content: '{"screenType":"select"}' } }] });
    },
    allowedAiOrigins: new Set(['https://vision.example.test']),
  });
  const req = {
    query: { providerId: 'fixture' },
    headers: { 'content-type': type },
    async *[Symbol.asyncIterator]() { yield image; },
  };
  const res = createRes();
  await app.handlers['POST /api/updown/screenshot'](req, res);
  return { res, outbound };
}

describe('UpDown screenshot image validation', () => {
  for (const { type, source, expected } of fixtures) {
    it(`sends the sanitized ${type} to the provider`, async () => {
      const header = type === 'image/jpeg' ? 'Image/JPG; fixture=yes' : type;
      const { res, outbound } = await analyze(source, header);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(outbound, [`data:${type};base64,${expected.toString('base64')}`]);
    });
  }

  it('rejects non-images, MIME mismatches, unsupported types and invalid chunk checksums before fetch', async () => {
    const brokenPng = Buffer.from(screenshotPng);
    brokenPng[41] ^= 0xff;
    for (const [image, type] of /** @type {[Buffer, string][]} */ ([
      [metadata, 'image/png'], [screenshotPng, 'image/jpeg'],
      [screenshotPng, 'text/png'], [brokenPng, 'image/png'],
    ])) {
      const { res, outbound } = await analyze(image, type);
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.deepEqual(outbound, []);
    }
  });
});
