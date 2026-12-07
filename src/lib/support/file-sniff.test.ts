// Khaga Support upload checks (plan §3): only allowlisted types, the bytes must be what the name and
// type claim (415 type_mismatch), SVG/HTML/scripts/archives/macro files are refused, and names are cleaned.
import { describe, expect, it } from 'vitest';
import { checkSupportFile, cleanFileName, declaredType, SUPPORT_FILE_LIMITS, SupportFileError } from './file-sniff';

const bytes = (...parts: (string | number[])[]) => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...Buffer.from(p, 'latin1')] : p)));
const PNG = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'rest');
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0], 'rest');
const PDF = bytes('%PDF-1.7\n');
const MP4 = bytes([0, 0, 0, 0x18], 'ftypisom', 'rest');
const HEIC = bytes([0, 0, 0, 0x18], 'ftypheic', 'rest');
const DOCX = bytes([0x50, 0x4b, 0x03, 0x04], '[Content_Types].xml', 'word/document.xml');
const XLSM = bytes([0x50, 0x4b, 0x03, 0x04], '[Content_Types].xml', 'xl/workbook.xml', 'xl/vbaProject.bin');
const ZIP = bytes([0x50, 0x4b, 0x03, 0x04], 'payload.exe');

const code = (fn: () => unknown) => {
  try { fn(); return 'ok'; } catch (error) { return error instanceof SupportFileError ? error.code : 'other'; }
};

describe('declared type', () => {
  it('takes a specific MIME type or else the extension, and both must agree', () => {
    expect(declaredType('a.png', 'image/png')).toBe('image/png');
    expect(declaredType('a.png', '')).toBe('image/png');
    expect(declaredType('a.log', 'application/octet-stream')).toBe('text/plain');
    expect(declaredType('a.csv', 'text/plain')).toBe('text/csv');
    expect(declaredType('a.png', 'image/jpeg')).toBeNull();
    expect(declaredType('a.svg', 'image/svg+xml')).toBeNull();
    expect(declaredType('a.html', 'text/html')).toBeNull();
    expect(declaredType('a.js', 'text/javascript')).toBeNull();
    expect(declaredType('a.exe', '')).toBeNull();
    expect(declaredType('a.zip', 'application/zip')).toBeNull();
  });
});

describe('checkSupportFile', () => {
  it('accepts files whose bytes are what they claim', () => {
    expect(checkSupportFile(PNG, 'shot.png', 'image/png', 'file')).toEqual({ mime: 'image/png', name: 'shot.png' });
    expect(checkSupportFile(JPEG, 'p.jpg', 'image/jpeg', 'file').mime).toBe('image/jpeg');
    expect(checkSupportFile(PDF, 'invoice.pdf', 'application/pdf', 'file').mime).toBe('application/pdf');
    expect(checkSupportFile(MP4, 'clip.mp4', 'video/mp4', 'file').mime).toBe('video/mp4');
    expect(checkSupportFile(DOCX, 'notes.docx', '', 'file').mime).toContain('wordprocessingml');
    expect(checkSupportFile(bytes('line one\nline two\n'), 'app.log', '', 'file').mime).toBe('text/plain');
    expect(checkSupportFile(bytes('{"a":1}'), 'data.json', 'application/json', 'file').mime).toBe('application/json');
  });

  it('refuses a mismatch with 415 type_mismatch', () => {
    expect(code(() => checkSupportFile(PDF, 'shot.png', 'image/png', 'file'))).toBe('type_mismatch');
    expect(code(() => checkSupportFile(PNG, 'doc.pdf', 'application/pdf', 'file'))).toBe('type_mismatch');
    expect(code(() => checkSupportFile(HEIC, 'clip.mp4', 'video/mp4', 'file'))).toBe('type_mismatch');
    expect(code(() => checkSupportFile(XLSM, 'sheet.xlsx', '', 'file'))).toBe('type_mismatch');
    expect(code(() => checkSupportFile(ZIP, 'notes.docx', '', 'file'))).toBe('type_mismatch');
    expect(code(() => checkSupportFile(bytes('{oops'), 'data.json', '', 'file'))).toBe('type_mismatch');
    expect(code(() => checkSupportFile(bytes('a\x00b'), 'app.log', '', 'file'))).toBe('type_mismatch');
    // Markup in a .txt is refused: a browser could render it.
    expect(code(() => checkSupportFile(bytes('<svg onload="alert(1)"/>'), 'x.txt', 'text/plain', 'file'))).toBe('type_mismatch');
    expect(code(() => checkSupportFile(bytes('<!DOCTYPE html><script>1</script>'), 'x.txt', '', 'file'))).toBe('type_mismatch');
  });

  it('refuses SVG, HTML, scripts and archives outright', () => {
    expect(code(() => checkSupportFile(bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'logo.svg', 'image/svg+xml', 'file'))).toBe('unsupported_type');
    expect(code(() => checkSupportFile(bytes('<html></html>'), 'page.html', 'text/html', 'file'))).toBe('unsupported_type');
    expect(code(() => checkSupportFile(bytes('alert(1)'), 'x.js', '', 'file'))).toBe('unsupported_type');
    expect(code(() => checkSupportFile(ZIP, 'x.zip', 'application/zip', 'file'))).toBe('unsupported_type');
    // A screenshot must be an image.
    expect(code(() => checkSupportFile(PDF, 'x.pdf', 'application/pdf', 'screenshot'))).toBe('unsupported_type');
  });

  it('bounds the size', () => {
    expect(code(() => checkSupportFile(new Uint8Array(0), 'a.txt', '', 'file'))).toBe('empty');
    expect(code(() => checkSupportFile(new Uint8Array(SUPPORT_FILE_LIMITS.fileBytes + 1), 'a.txt', '', 'file'))).toBe('too_large');
  });
});

describe('cleanFileName', () => {
  it('drops paths and control characters and keeps the extension within 200 characters', () => {
    expect(cleanFileName('C:\\Users\\me\\bad"name<>.png', 'image/png')).toBe('badname.png');
    expect(cleanFileName('../../etc/passwd.txt', 'text/plain')).toBe('passwd.txt');
    expect(cleanFileName('', 'application/pdf')).toBe('file.pdf');
    const long = cleanFileName(`${'x'.repeat(300)}.pdf`, 'application/pdf');
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.endsWith('.pdf')).toBe(true);
  });
});
