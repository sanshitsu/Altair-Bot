import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * Pembangun berkas sintetis untuk pengujian. Berkas dirakit byte demi byte mengikuti spesifikasi
 * (Adobe Photoshop File Formats, XMP, Kiwi/Figma, ZIP) sehingga inspektor teruji tanpa memerlukan
 * perangkat lunak Adobe atau Figma.
 */

/* ------------------------------ umum ------------------------------ */

export function tempFile(name, data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-test-'));
  const full = path.join(dir, name);
  fs.writeFileSync(full, data);
  return full;
}

const u16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const i32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
const f64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(n);
  return b;
};
const padTo = (buffer, multiple) => {
  const target = Math.ceil(buffer.length / multiple) * multiple;
  return target === buffer.length ? buffer : Buffer.concat([buffer, Buffer.alloc(target - buffer.length)]);
};
const utf16be = (text) => Buffer.from(text, 'utf16le').swap16();
const unicodeString = (text, { nullTerminated = false } = {}) => {
  const value = nullTerminated ? `${text}\0` : text;
  return Buffer.concat([u32(value.length), utf16be(value)]);
};
const pascal = (text, multiple = 1) => {
  const bytes = Buffer.from(text, 'latin1');
  return padTo(Buffer.concat([Buffer.from([bytes.length]), bytes]), multiple);
};

/* ------------------------------- PSD ------------------------------ */

const PSB_BIG_KEYS = new Set(['LMsk', 'Lr16', 'Lr32', 'Layr', 'Mt16', 'Mt32', 'Mtrn', 'Alph', 'FMsk', 'lnk2', 'FEid', 'FXid', 'PxSD']);

/** Blok tambahan 8BIM. `lengthIncludesPadding` meniru Photoshop yang membulatkan panjang ke kelipatan 4. */
function taggedBlock(key, data, { psb = false, lengthIncludesPadding = false } = {}) {
  const padded = padTo(data, 4);
  const lengthValue = lengthIncludesPadding ? padded.length : data.length;
  const big = psb && PSB_BIG_KEYS.has(key);
  return Buffer.concat([Buffer.from('8BIM'), Buffer.from(key, 'latin1'), big ? u64(lengthValue) : u32(lengthValue), padded]);
}

function descriptorKey(key) {
  return key.length === 4 ? Buffer.concat([u32(0), Buffer.from(key, 'latin1')]) : Buffer.concat([u32(key.length), Buffer.from(key, 'latin1')]);
}

function escapePdf(bytes) {
  const out = [];
  for (const b of bytes) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) out.push(0x5c);
    out.push(b);
  }
  return Buffer.from(out);
}

function engineData({ fonts, text }) {
  const fontEntries = fonts.map((name) =>
    Buffer.concat([
      Buffer.from('\t\t<<\n\t\t\t/Name ('),
      escapePdf(Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be(name)])),
      Buffer.from(')\n\t\t\t/Script 0\n\t\t\t/FontType 1\n\t\t\t/Synthetic 0\n\t\t>>\n'),
    ])
  );
  return Buffer.concat([
    Buffer.from('\n\n<<\n\t/EngineDict\n\t<<\n\t\t/Editor\n\t\t<<\n\t\t\t/Text ('),
    escapePdf(Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be(text)])),
    Buffer.from(')\n\t\t>>\n\t>>\n\t/ResourceDict\n\t<<\n\t\t/FontSet [\n'),
    ...fontEntries,
    Buffer.from('\t\t]\n\t\t/MojiKumiSet [\n\t\t<<\n\t\t\t/InternalName (shift-jis)\n\t\t>>\n\t\t]\n\t>>\n>>'),
  ]);
}

function textBlockData({ content, fonts }) {
  const engine = engineData({ fonts, text: content });
  const item = (key, osType, payload) => Buffer.concat([descriptorKey(key), Buffer.from(osType, 'latin1'), payload]);
  const descriptor = Buffer.concat([
    unicodeString(''),
    descriptorKey('TxLr'),
    u32(2),
    item('Txt ', 'TEXT', unicodeString(content.replace(/\n/g, '\r'))),
    item('EngineData', 'tdta', Buffer.concat([u32(engine.length), engine])),
  ]);
  return Buffer.concat([
    u16(1),
    Buffer.alloc(48),
    u16(50),
    u32(16),
    descriptor,
    u16(1),
    u32(16),
    Buffer.concat([unicodeString(''), descriptorKey('warp'), u32(0)]),
    Buffer.alloc(32),
  ]);
}

function smartObjectData(uniqueId) {
  return Buffer.concat([
    Buffer.from('soLD'),
    u32(4),
    u32(16),
    unicodeString(''),
    descriptorKey('null'),
    u32(1),
    descriptorKey('Idnt'),
    Buffer.from('TEXT'),
    unicodeString(uniqueId),
  ]);
}

function linkedRecord({ uniqueId, type, name, fileType = 'PNGf', data = Buffer.alloc(0) }) {
  const body = Buffer.concat([
    Buffer.from(type, 'latin1'),
    u32(7),
    pascal(uniqueId),
    unicodeString(name, { nullTerminated: true }),
    Buffer.from(fileType, 'latin1'),
    Buffer.from('    '),
    u64(data.length),
    Buffer.from([0]),
    unicodeString(''),
    f64(0),
    Buffer.from([0]),
    data,
  ]);
  return padTo(Buffer.concat([u64(body.length), body]), 4);
}

export function buildIccProfile({ description = 'sRGB IEC61966-2.1', colorSpace = 'RGB ' } = {}) {
  const ascii = Buffer.from(`${description}\0`, 'latin1');
  const descTag = Buffer.concat([Buffer.from('desc'), Buffer.alloc(4), u32(ascii.length), ascii]);
  const header = Buffer.alloc(128);
  header.write(colorSpace, 16, 'latin1');
  header.write('mntr', 12, 'latin1');
  const tableLength = 4 + 12;
  const tagOffset = 128 + tableLength;
  return Buffer.concat([header, u32(1), Buffer.from('desc'), u32(tagOffset), u32(descTag.length), descTag]);
}

function layerRecord(layer, { psb }) {
  const blocks = [];
  if (layer.unicodeName !== false) blocks.push(taggedBlock('luni', unicodeString(layer.name, { nullTerminated: true }), { psb, lengthIncludesPadding: layer.paddedLengths }));
  if (layer.text) blocks.push(taggedBlock('TySh', textBlockData(layer.text), { psb, lengthIncludesPadding: layer.paddedLengths }));
  if (layer.smartObject) blocks.push(taggedBlock('SoLd', smartObjectData(layer.smartObject.uniqueId), { psb, lengthIncludesPadding: layer.paddedLengths }));
  if (layer.group) blocks.push(taggedBlock('lsct', u32(layer.group === 'end' ? 3 : 1), { psb, lengthIncludesPadding: layer.paddedLengths }));
  if (layer.shape) blocks.push(taggedBlock('vmsk', Buffer.alloc(8), { psb }));

  const extra = Buffer.concat([u32(0), u32(0), pascal(layer.name.slice(0, 31), 4), ...blocks]);
  return Buffer.concat([
    i32(0), i32(0), i32(0), i32(0), // rect
    u16(1),
    u16(0), psb ? u64(2) : u32(2), // satu kanal, data 2 byte (hanya penanda kompresi)
    Buffer.from('8BIM'), Buffer.from('norm'),
    Buffer.from([255, 0, layer.hidden ? 2 : 0, 0]),
    u32(extra.length),
    extra,
  ]);
}

/**
 * @param {{
 *  width?: number, height?: number, colorMode?: number, depth?: number, psb?: boolean, dpi?: number,
 *  channels?: number, layers?: any[], linked?: any[], xmp?: string, icc?: Buffer, imageData?: Buffer,
 *  compression?: 0 | 1,
 * }} options
 */
export function buildPsd({
  width = 8,
  height = 8,
  colorMode = 3,
  depth = 8,
  psb = false,
  dpi = 300,
  channels = colorMode === 4 ? 4 : colorMode === 1 ? 1 : 3,
  layers = [],
  linked = [],
  xmp = null,
  icc = null,
} = {}) {
  const header = Buffer.concat([Buffer.from('8BPS'), u16(psb ? 2 : 1), Buffer.alloc(6), u16(channels), u32(height), u32(width), u16(depth), u16(colorMode)]);

  const resource = (id, data) => {
    const body = data.length % 2 === 1 ? Buffer.concat([data, Buffer.from([0])]) : data;
    return Buffer.concat([Buffer.from('8BIM'), u16(id), Buffer.from([0, 0]), u32(data.length), body]);
  };
  const resources = [];
  if (dpi) resources.push(resource(1005, Buffer.concat([u32(dpi * 65536), u16(1), u16(1), u32(dpi * 65536), u16(1), u16(1)])));
  if (icc) resources.push(resource(1039, icc));
  if (xmp) resources.push(resource(1060, Buffer.from(xmp, 'utf8')));
  const resourceBlock = Buffer.concat(resources);

  const records = layers.map((layer) => layerRecord(layer, { psb }));
  const channelData = layers.map(() => u16(0));
  const layerBody = layers.length > 0 ? Buffer.concat([Buffer.from([0, layers.length]), ...records, ...channelData]) : Buffer.alloc(0);

  const globalBlocks = [];
  if (linked.length > 0) {
    globalBlocks.push(taggedBlock('lnk2', Buffer.concat(linked.map(linkedRecord)), { psb }));
  }

  const sixteenBit = depth !== 8;
  let layerInfo;
  if (sixteenBit && layers.length > 0) {
    layerInfo = psb ? u64(0) : u32(0);
    globalBlocks.unshift(taggedBlock('Lr16', layerBody, { psb }));
  } else {
    const paddedBody = padTo(layerBody, 2);
    layerInfo = Buffer.concat([psb ? u64(paddedBody.length) : u32(paddedBody.length), paddedBody]);
  }

  const globalMask = u32(0);
  const layerSectionBody = Buffer.concat([layerInfo, globalMask, ...globalBlocks]);
  const layerSection = layers.length > 0 || linked.length > 0 ? Buffer.concat([psb ? u64(layerSectionBody.length) : u32(layerSectionBody.length), layerSectionBody]) : psb ? u64(0) : u32(0);

  const imageData = Buffer.concat([u16(0), Buffer.alloc(width * height * channels * (depth / 8))]);

  return Buffer.concat([header, u32(0), u32(resourceBlock.length), resourceBlock, layerSection, imageData]);
}

/* ------------------------------- AI ------------------------------- */

/** XMP bergaya Illustrator. */
export function buildAiXmp({ creator = 'Adobe Illustrator 28.0 (Windows)', plates = null, swatchModes = [], fonts = [], manifest = [], startup = 'Print' } = {}) {
  const swatches = swatchModes
    .map((mode, i) =>
      mode === 'RGB'
        ? `<rdf:li rdf:parseType="Resource"><xmpG:swatchName>Warna ${i}</xmpG:swatchName><xmpG:mode>RGB</xmpG:mode><xmpG:type>PROCESS</xmpG:type><xmpG:red>30</xmpG:red><xmpG:green>64</xmpG:green><xmpG:blue>175</xmpG:blue></rdf:li>`
        : `<rdf:li rdf:parseType="Resource"><xmpG:swatchName>Warna ${i}</xmpG:swatchName><xmpG:mode>CMYK</xmpG:mode><xmpG:type>PROCESS</xmpG:type><xmpG:cyan>100.0</xmpG:cyan><xmpG:magenta>80.0</xmpG:magenta><xmpG:yellow>0.0</xmpG:yellow><xmpG:black>0.0</xmpG:black></rdf:li>`
    )
    .join('');
  const fontXml = fonts
    .map((f) => `<rdf:li rdf:parseType="Resource"><stFnt:fontName>${f.name}</stFnt:fontName><stFnt:fontFamily>${f.family ?? f.name}</stFnt:fontFamily><stFnt:fontFace>${f.face ?? 'Regular'}</stFnt:fontFace><stFnt:fontType>TrueType</stFnt:fontType></rdf:li>`)
    .join('');
  const manifestXml = manifest
    .map((m) => `<rdf:li rdf:parseType="Resource"><stMfs:linkForm>${m.linkForm}</stMfs:linkForm><stMfs:reference rdf:parseType="Resource"><stRef:filePath>${m.path ?? ''}</stRef:filePath></stMfs:reference></rdf:li>`)
    .join('');

  return [
    '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="">',
    `<xmp:CreatorTool>${creator}</xmp:CreatorTool>`,
    `<illustrator:StartupProfile>${startup}</illustrator:StartupProfile>`,
    plates ? `<xmpTPg:PlateNames><rdf:Seq>${plates.map((p) => `<rdf:li>${p}</rdf:li>`).join('')}</rdf:Seq></xmpTPg:PlateNames>` : '',
    swatchModes.length ? `<xmpTPg:SwatchGroups><rdf:Seq><rdf:li rdf:parseType="Resource"><xmpG:groupName>Default</xmpG:groupName><xmpG:Colorants><rdf:Seq>${swatches}</rdf:Seq></xmpG:Colorants></rdf:li></rdf:Seq></xmpTPg:SwatchGroups>` : '',
    fonts.length ? `<xmpTPg:Fonts><rdf:Bag>${fontXml}</rdf:Bag></xmpTPg:Fonts>` : '',
    manifest.length ? `<xmpMM:Manifest><rdf:Seq>${manifestXml}</rdf:Seq></xmpMM:Manifest>` : '',
    '</rdf:Description></rdf:RDF></x:xmpmeta>',
    '<?xpacket end="w"?>',
  ].join('\n');
}

export function buildAi({ xmp = null, imageObjects = 0, filler = 0, postscript = false, dsc = '' } = {}) {
  if (postscript) {
    return Buffer.from(`%!PS-Adobe-3.0 EPSF-3.0\n%%Creator: Adobe Illustrator(R) 8.0\n${dsc}\n%%EndComments\n${xmp ?? ''}\n%%EOF\n`, 'latin1');
  }
  const images = Array.from({ length: imageObjects }, (_, i) => `${i + 10} 0 obj\n<< /Type /XObject /Subtype /Image /Width 10 >>\nendobj\n`).join('');
  return Buffer.concat([
    Buffer.from('%PDF-1.5\n%\xE2\xE3\xCF\xD3\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'latin1'),
    Buffer.alloc(filler, 0x20),
    Buffer.from(images, 'latin1'),
    Buffer.from(xmp ?? '', 'utf8'),
    Buffer.from('\n%%EOF\n'),
  ]);
}

/* ------------------------------ Kiwi / FIG ------------------------------ */

class ByteWriter {
  constructor() {
    this.bytes = [];
  }
  byte(b) {
    this.bytes.push(b & 255);
  }
  varUint(value) {
    let v = value;
    do {
      let b = v % 128;
      v = Math.floor(v / 128);
      if (v > 0) b |= 128;
      this.byte(b);
    } while (v > 0);
  }
  varInt(value) {
    this.varUint(value < 0 ? -value * 2 - 1 : value * 2);
  }
  varFloat(value) {
    if (value === 0) {
      this.byte(0);
      return;
    }
    const tmp = Buffer.alloc(4);
    tmp.writeFloatLE(value, 0);
    let bits = tmp.readInt32LE(0);
    bits = (bits >>> 23) | (bits << 9);
    if ((bits & 255) === 0) {
      this.byte(0);
      return;
    }
    this.byte(bits);
    this.byte(bits >> 8);
    this.byte(bits >> 16);
    this.byte(bits >> 24);
  }
  cstring(text) {
    for (const b of Buffer.from(text, 'utf8')) this.byte(b);
    this.byte(0);
  }
  raw(buffer) {
    for (const b of buffer) this.byte(b);
  }
  toBuffer() {
    return Buffer.from(this.bytes);
  }
}

const NATIVE = ['bool', 'byte', 'int', 'uint', 'float', 'string', 'int64', 'uint64'];
const KIND_INDEX = { ENUM: 0, STRUCT: 1, MESSAGE: 2 };

export function encodeKiwiSchema(definitions) {
  const w = new ByteWriter();
  const index = new Map(definitions.map((d, i) => [d.name, i]));
  w.varUint(definitions.length);
  for (const def of definitions) {
    w.cstring(def.name);
    w.byte(KIND_INDEX[def.kind]);
    w.varUint(def.fields.length);
    def.fields.forEach((field, i) => {
      w.cstring(field.name);
      if (def.kind === 'ENUM') w.varInt(0);
      else if (NATIVE.includes(field.type)) w.varInt(~NATIVE.indexOf(field.type));
      else w.varInt(index.get(field.type));
      w.byte(field.isArray ? 1 : 0);
      w.varUint(field.value ?? i + 1);
    });
  }
  return w.toBuffer();
}

function encodeValue(w, definitions, typeName, value) {
  switch (typeName) {
    case 'bool':
      return w.byte(value ? 1 : 0);
    case 'byte':
      return w.byte(value);
    case 'int':
      return w.varInt(value);
    case 'uint':
      return w.varUint(value);
    case 'float':
      return w.varFloat(value);
    case 'string':
      return w.cstring(value);
    default: {
      const def = definitions.find((d) => d.name === typeName);
      if (def.kind === 'ENUM') return w.varUint(def.fields.find((f) => f.name === value).value);
      if (def.kind === 'STRUCT') {
        for (const field of def.fields) encodeField(w, definitions, field, value[field.name]);
        return undefined;
      }
      for (const [i, field] of def.fields.entries()) {
        if (value[field.name] === undefined) continue;
        w.varUint(field.value ?? i + 1);
        encodeField(w, definitions, field, value[field.name]);
      }
      return w.byte(0);
    }
  }
}

function encodeField(w, definitions, field, value) {
  if (!field.isArray) return encodeValue(w, definitions, field.type, value);
  w.varUint(value.length);
  if (field.type === 'byte') return w.raw(value);
  for (const item of value) encodeValue(w, definitions, field.type, item);
  return undefined;
}

export function encodeKiwiMessage(definitions, rootName, value) {
  const w = new ByteWriter();
  encodeValue(w, definitions, rootName, value);
  return w.toBuffer();
}

/** Skema mini yang meniru nama tipe/field Figma yang dibaca inspektor. */
export const MINI_FIGMA_SCHEMA = [
  { name: 'NodeType', kind: 'ENUM', fields: ['NONE', 'DOCUMENT', 'CANVAS', 'FRAME', 'TEXT', 'RECTANGLE'].map((name, value) => ({ name, value })) },
  { name: 'PaintType', kind: 'ENUM', fields: ['SOLID', 'IMAGE'].map((name, value) => ({ name, value })) },
  { name: 'GUID', kind: 'STRUCT', fields: [{ name: 'sessionID', type: 'uint' }, { name: 'localID', type: 'uint' }] },
  { name: 'Vector', kind: 'STRUCT', fields: [{ name: 'x', type: 'float' }, { name: 'y', type: 'float' }] },
  { name: 'Color', kind: 'STRUCT', fields: ['r', 'g', 'b', 'a'].map((name) => ({ name, type: 'float' })) },
  { name: 'ParentIndex', kind: 'MESSAGE', fields: [{ name: 'guid', type: 'GUID' }, { name: 'position', type: 'string' }] },
  { name: 'FontName', kind: 'MESSAGE', fields: [{ name: 'family', type: 'string' }, { name: 'style', type: 'string' }, { name: 'postscript', type: 'string' }] },
  { name: 'TextData', kind: 'MESSAGE', fields: [{ name: 'characters', type: 'string' }] },
  { name: 'Image', kind: 'MESSAGE', fields: [{ name: 'hash', type: 'byte', isArray: true }, { name: 'name', type: 'string' }] },
  {
    name: 'Paint',
    kind: 'MESSAGE',
    fields: [
      { name: 'type', type: 'PaintType' },
      { name: 'color', type: 'Color' },
      { name: 'opacity', type: 'float' },
      { name: 'visible', type: 'bool' },
      { name: 'image', type: 'Image' },
    ],
  },
  {
    name: 'NodeChange',
    kind: 'MESSAGE',
    fields: [
      { name: 'guid', type: 'GUID' },
      { name: 'parentIndex', type: 'ParentIndex' },
      { name: 'type', type: 'NodeType' },
      { name: 'name', type: 'string' },
      { name: 'visible', type: 'bool' },
      { name: 'size', type: 'Vector' },
      { name: 'fontName', type: 'FontName' },
      { name: 'fontSize', type: 'float' },
      { name: 'textData', type: 'TextData' },
      { name: 'fillPaints', type: 'Paint', isArray: true },
      { name: 'internalOnly', type: 'string' },
    ],
  },
  { name: 'Message', kind: 'MESSAGE', fields: [{ name: 'type', type: 'uint' }, { name: 'nodeChanges', type: 'NodeChange', isArray: true }] },
];

/** Node contoh: 1 halaman, 1 frame 1080×1350, 2 teks, 1 persegi berisi gambar & warna solid. */
export function sampleFigmaNodes({ imageHash = Buffer.from('aabbccddeeff00112233445566778899aabbccdd', 'hex') } = {}) {
  return [
    { guid: { sessionID: 0, localID: 0 }, type: 'DOCUMENT', name: 'Document' },
    { guid: { sessionID: 0, localID: 1 }, parentIndex: { guid: { sessionID: 0, localID: 0 }, position: 'a' }, type: 'CANVAS', name: 'Halaman 1' },
    { guid: { sessionID: 1, localID: 2 }, parentIndex: { guid: { sessionID: 0, localID: 1 }, position: 'a' }, type: 'FRAME', name: 'IG Feed', size: { x: 1080, y: 1350 }, internalOnly: 'abaikan' },
    { guid: { sessionID: 1, localID: 3 }, parentIndex: { guid: { sessionID: 1, localID: 2 }, position: 'a' }, type: 'TEXT', name: 'Judul', visible: true, fontName: { family: 'Montserrat', style: 'Bold', postscript: 'Montserrat-Bold' }, fontSize: 64, textData: { characters: 'DISKON 50%' } },
    { guid: { sessionID: 1, localID: 4 }, parentIndex: { guid: { sessionID: 1, localID: 2 }, position: 'b' }, type: 'TEXT', name: 'Sub', visible: true, fontName: { family: 'Comic Sans MS', style: 'Regular', postscript: 'ComicSansMS' }, fontSize: 24, textData: { characters: 'Khusus hari ini' } },
    {
      guid: { sessionID: 1, localID: 5 },
      parentIndex: { guid: { sessionID: 1, localID: 2 }, position: 'c' },
      type: 'RECTANGLE',
      name: 'Latar',
      visible: true,
      fillPaints: [
        { type: 'SOLID', color: { r: 30 / 255, g: 64 / 255, b: 175 / 255, a: 1 }, opacity: 1, visible: true },
        { type: 'IMAGE', image: { hash: imageHash, name: 'foto.png' }, visible: true },
      ],
    },
  ];
}

export function buildKiwiCanvas({ nodes = sampleFigmaNodes(), compression = 'deflate', version = 101 } = {}) {
  const schema = encodeKiwiSchema(MINI_FIGMA_SCHEMA);
  const data = encodeKiwiMessage(MINI_FIGMA_SCHEMA, 'Message', { type: 1, nodeChanges: nodes });
  const compress = (buffer) => (compression === 'zstd' ? zlib.zstdCompressSync(buffer) : zlib.deflateRawSync(buffer));
  const chunks = [compress(schema), compress(data)];
  const prelude = Buffer.concat([Buffer.from('fig-kiwi'), Buffer.from(Uint32Array.of(version).buffer)]);
  const body = chunks.map((chunk) => Buffer.concat([Buffer.from(Uint32Array.of(chunk.length).buffer), chunk]));
  return Buffer.concat([prelude, ...body]);
}

/* ------------------------------- ZIP ------------------------------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const b of buffer) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const deflate = entry.method !== 0;
    const data = deflate ? zlib.deflateRawSync(entry.data) : entry.data;
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, eocd]);
}

/** Berkas .fig modern (ZIP): canvas.fig + meta.json + thumbnail + images/. */
export function buildFigZip({ nodes, images = {}, meta = { file_name: 'Katalog Promo' }, thumbnail = Buffer.from('thumb'), compression } = {}) {
  const entries = [
    { name: 'canvas.fig', data: buildKiwiCanvas({ nodes, compression }) },
    { name: 'meta.json', data: Buffer.from(JSON.stringify(meta)) },
    { name: 'thumbnail.png', data: thumbnail, method: 0 },
  ];
  for (const [hash, data] of Object.entries(images)) entries.push({ name: `images/${hash}`, data, method: 0 });
  return buildZip(entries);
}

/* ------------------------------- MP4 ------------------------------- */

/** MP4 minimal: ftyp + mdat + moov(mvhd). `moovFirst` meniru berkas "faststart". */
export function buildMp4({ durationSec = 12.5, timescale = 1000, version = 0, moovFirst = false, mdatBytes = 2048 } = {}) {
  const box = (type, payload) => {
    const out = Buffer.alloc(8 + payload.length);
    out.writeUInt32BE(8 + payload.length, 0);
    out.write(type, 4, 'latin1');
    payload.copy(out, 8);
    return out;
  };
  const ftyp = box('ftyp', Buffer.concat([Buffer.from('isom'), Buffer.alloc(4), Buffer.from('isomiso2')]));
  const mvhdBody = version === 1 ? Buffer.alloc(112) : Buffer.alloc(100);
  mvhdBody[0] = version;
  if (version === 1) {
    mvhdBody.writeUInt32BE(timescale, 20);
    mvhdBody.writeBigUInt64BE(BigInt(Math.round(durationSec * timescale)), 24);
  } else {
    mvhdBody.writeUInt32BE(timescale, 12);
    mvhdBody.writeUInt32BE(Math.round(durationSec * timescale), 16);
  }
  const moov = box('moov', box('mvhd', mvhdBody));
  const mdat = box('mdat', Buffer.alloc(mdatBytes, 1));
  return Buffer.concat(moovFirst ? [ftyp, moov, mdat] : [ftyp, mdat, moov]);
}
