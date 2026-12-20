// Makes the .xlsx files the import suites read.
import { deflateRawSync } from "node:zlib";

/** A ZIP of `files`, deflated or stored — what an .xlsx is. No CRCs: the reader doesn't check them. */
export function zip(files: Record<string, string>, deflate: boolean): Uint8Array {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, "utf8");
    const data = deflate ? deflateRawSync(raw) : raw;
    const n = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(n.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(deflate ? 8 : 0, 10);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt32LE(raw.length, 24);
    head.writeUInt16LE(n.length, 28);
    head.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    central.push(head, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, dir, end]));
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** A workbook whose one sheet is `rows`: strings shared, numbers as numbers, empty cells left out, as a spreadsheet writes them. */
export function xlsx(rows: Array<Array<string | number>>, deflate = true): Uint8Array {
  const shared: string[] = [];
  const col = (i: number) => String.fromCharCode(65 + i);
  const sheet = rows
    .map((r, ri) => {
      if (r.length === 0) return "";
      const cells = r
        .map((v, ci) => {
          if (v === "") return "";
          if (typeof v === "number") return `<c r="${col(ci)}${ri + 1}"><v>${v}</v></c>`;
          let at = shared.indexOf(v);
          if (at < 0) at = shared.push(v) - 1;
          return `<c r="${col(ci)}${ri + 1}" t="s"><v>${at}</v></c>`;
        })
        .join("");
      return `<row r="${ri + 1}">${cells}</row>`;
    })
    .join("");
  return zip(
    {
      "[Content_Types].xml": "<Types/>",
      "xl/workbook.xml": `<workbook><sheets><sheet name="Journal" sheetId="1" r:id="rId7"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="styles.xml"/><Relationship Id="rId7" Target="worksheets/report.xml"/></Relationships>`,
      "xl/sharedStrings.xml": `<sst>${shared.map((s) => `<si><t>${esc(s)}</t></si>`).join("")}</sst>`,
      "xl/worksheets/report.xml": `<worksheet><sheetData>${sheet}</sheetData></worksheet>`,
    },
    deflate
  );
}
