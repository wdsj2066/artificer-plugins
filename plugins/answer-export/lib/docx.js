function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

let crcTable = null
function getCrcTable() {
  if (crcTable) return crcTable
  crcTable = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    crcTable[index] = value >>> 0
  }
  return crcTable
}

function crc32(bytes) {
  const table = getCrcTable()
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) {
    crc = table[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function dosDateTime(date) {
  const value = date instanceof Date ? date : new Date(date)
  const year = Math.max(1980, value.getFullYear())
  const time = (value.getHours() << 11) | (value.getMinutes() << 5) | Math.floor(value.getSeconds() / 2)
  const day = ((year - 1980) << 9) | ((value.getMonth() + 1) << 5) | value.getDate()
  return { time, date: day }
}

export function createZip(entries, date = new Date()) {
  const encoder = new TextEncoder()
  const { time, date: dosDate } = dosDateTime(date)
  const chunks = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const data = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content
    const crc = crc32(data)
    const local = new Uint8Array(30 + nameBytes.length)
    const localView = new DataView(local.buffer)
    localView.setUint32(0, 0x04034b50, true)
    localView.setUint16(4, 20, true)
    localView.setUint16(6, 0x0800, true)
    localView.setUint16(8, 0, true)
    localView.setUint16(10, time, true)
    localView.setUint16(12, dosDate, true)
    localView.setUint32(14, crc, true)
    localView.setUint32(18, data.length, true)
    localView.setUint32(22, data.length, true)
    localView.setUint16(26, nameBytes.length, true)
    localView.setUint16(28, 0, true)
    local.set(nameBytes, 30)
    chunks.push(local, data)

    const directory = new Uint8Array(46 + nameBytes.length)
    const directoryView = new DataView(directory.buffer)
    directoryView.setUint32(0, 0x02014b50, true)
    directoryView.setUint16(4, 20, true)
    directoryView.setUint16(6, 20, true)
    directoryView.setUint16(8, 0x0800, true)
    directoryView.setUint16(10, 0, true)
    directoryView.setUint16(12, time, true)
    directoryView.setUint16(14, dosDate, true)
    directoryView.setUint32(16, crc, true)
    directoryView.setUint32(20, data.length, true)
    directoryView.setUint32(24, data.length, true)
    directoryView.setUint16(28, nameBytes.length, true)
    directoryView.setUint16(30, 0, true)
    directoryView.setUint16(32, 0, true)
    directoryView.setUint16(34, 0, true)
    directoryView.setUint16(36, 0, true)
    directoryView.setUint32(38, 0, true)
    directoryView.setUint32(42, offset, true)
    directory.set(nameBytes, 46)
    central.push(directory)
    offset += local.length + data.length
  }
  const centralOffset = offset
  let centralSize = 0
  for (const directory of central) {
    centralSize += directory.length
    chunks.push(directory)
  }
  const end = new Uint8Array(22)
  const endView = new DataView(end.buffer)
  endView.setUint32(0, 0x06054b50, true)
  endView.setUint16(4, 0, true)
  endView.setUint16(6, 0, true)
  endView.setUint16(8, entries.length, true)
  endView.setUint16(10, entries.length, true)
  endView.setUint32(12, centralSize, true)
  endView.setUint32(16, centralOffset, true)
  endView.setUint16(20, 0, true)
  chunks.push(end)
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const output = new Uint8Array(total)
  let position = 0
  for (const chunk of chunks) {
    output.set(chunk, position)
    position += chunk.length
  }
  return output
}

function run(text, { bold = false, italic = false, code = false, color = null, size = null } = {}) {
  const props = []
  if (code) props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Consolas"/>')
  if (bold) props.push('<w:b/>')
  if (italic) props.push('<w:i/>')
  if (color) props.push(`<w:color w:val="${color}"/>`)
  if (size) props.push(`<w:sz w:val="${size}"/>`)
  const propsXml = props.length ? `<w:rPr>${props.join('')}</w:rPr>` : ''
  return `<w:r>${propsXml}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`
}

function inlineRuns(text, base = {}) {
  const output = []
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]\n]+\]\([^)\n]+\))/g
  let lastIndex = 0
  let match
  while ((match = pattern.exec(text))) {
    if (match.index > lastIndex) output.push(run(text.slice(lastIndex, match.index), base))
    const token = match[0]
    if (token.startsWith('`')) {
      output.push(run(token.slice(1, -1), { ...base, code: true }))
    } else if (token.startsWith('**') || token.startsWith('__')) {
      output.push(run(token.slice(2, -2), { ...base, bold: true }))
    } else if (token.startsWith('*') || token.startsWith('_')) {
      output.push(run(token.slice(1, -1), { ...base, italic: true }))
    } else {
      const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
      if (link) output.push(run(`${link[1]} (${link[2]})`, base))
    }
    lastIndex = pattern.lastIndex
  }
  if (lastIndex < text.length) output.push(run(text.slice(lastIndex), base))
  return output.join('')
}

function paragraph(runsXml, { style = null, indent = null, spacing = null, jc = null, border = null } = {}) {
  const props = []
  if (style) props.push(`<w:pStyle w:val="${style}"/>`)
  if (spacing) props.push(`<w:spacing ${spacing}/>`)
  if (indent) props.push(`<w:ind ${indent}/>`)
  if (jc) props.push(`<w:jc w:val="${jc}"/>`)
  if (border) props.push(`<w:pBdr>${border}</w:pBdr>`)
  const propsXml = props.length ? `<w:pPr>${props.join('')}</w:pPr>` : ''
  return `<w:p>${propsXml}${runsXml}</w:p>`
}

function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line)
}

function splitTableRow(line) {
  let value = line.trim()
  if (value.startsWith('|')) value = value.slice(1)
  if (value.endsWith('|')) value = value.slice(0, -1)
  return value.split('|').map(cell => cell.trim())
}

function buildTable(rows) {
  const columns = Math.max(...rows.map(row => row.length), 1)
  const grid = rows.map(row => {
    const cells = [...row]
    while (cells.length < columns) cells.push('')
    return cells
  })
  const width = Math.floor(9000 / columns)
  const border = [
    '<w:top w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>',
    '<w:left w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>',
    '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>',
    '<w:right w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>',
    '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>',
    '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>'
  ].join('')
  const parts = [`<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${border}</w:tblBorders></w:tblPr><w:tblGrid>${Array.from({ length: columns }, () => `<w:gridCol w:w="${width}"/>`).join('')}</w:tblGrid>`]
  grid.forEach((row, rowIndex) => {
    parts.push('<w:tr>')
    for (const cell of row) {
      const shading = rowIndex === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/>' : ''
      parts.push(`<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${shading}</w:tcPr>${paragraph(inlineRuns(cell, { bold: rowIndex === 0 }), { spacing: 'w:before="40" w:after="40"' })}</w:tc>`)
    }
    parts.push('</w:tr>')
  })
  parts.push('</w:tbl>')
  return parts.join('')
}

export function markdownToWordXml(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n')
  const blocks = []
  let index = 0
  let paragraphLines = []
  const flushParagraph = () => {
    if (!paragraphLines.length) return
    const linesToRender = paragraphLines.map(line => line.trim())
    paragraphLines = []
    if (!linesToRender.some(Boolean)) return
    const runs = linesToRender
      .map((line, lineIndex) => `${lineIndex ? '<w:r><w:br/></w:r>' : ''}${inlineRuns(line)}`)
      .join('')
    blocks.push(paragraph(runs))
  }
  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trim()
    if (!trimmed) {
      flushParagraph()
      index += 1
      continue
    }
    if (trimmed.startsWith('```')) {
      flushParagraph()
      index += 1
      const codeLines = []
      while (index < lines.length && !lines[index].trim().startsWith('```')) {
        codeLines.push(lines[index])
        index += 1
      }
      if (index < lines.length) index += 1
      const content = codeLines.length ? codeLines.join('\n') : ' '
      const runs = content
        .split('\n')
        .map((codeLine, lineIndex) => `${lineIndex ? '<w:r><w:br/></w:r>' : ''}${run(codeLine || ' ', { code: true, size: 18 })}`)
        .join('')
      blocks.push(paragraph(runs, { style: 'Code' }))
      continue
    }
    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      flushParagraph()
      const level = Math.min(heading[1].length, 4)
      blocks.push(paragraph(inlineRuns(heading[2].trim()), { style: `Heading${level}` }))
      index += 1
      continue
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(trimmed)) {
      flushParagraph()
      index += 1
      continue
    }
    if (trimmed.startsWith('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
      flushParagraph()
      const rows = [splitTableRow(trimmed)]
      index += 2
      while (index < lines.length && lines[index].trim().startsWith('|')) {
        rows.push(splitTableRow(lines[index]))
        index += 1
      }
      blocks.push(buildTable(rows))
      blocks.push('<w:p/>')
      continue
    }
    const quote = line.match(/^\s*>\s?(.*)$/)
    if (quote) {
      flushParagraph()
      blocks.push(paragraph(inlineRuns(quote[1], { italic: true, color: '6B7280' }), { style: 'Quote' }))
      index += 1
      continue
    }
    const list = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/)
    if (list) {
      flushParagraph()
      const marker = /^\d/.test(list[1]) ? list[1].replace(/[.)]$/, '.') : '•'
      blocks.push(paragraph(inlineRuns(`${marker} ${list[2]}`), { indent: 'w:left="420" w:hanging="240"' }))
      index += 1
      continue
    }
    paragraphLines.push(line)
    index += 1
  }
  flushParagraph()
  return blocks.join('')
}

function buildStylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei"/><w:sz w:val="22"/></w:rPr></w:rPrDefault>
    <w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="320" w:after="160"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="140"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="30"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="100"/><w:outlineLvl w:val="3"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/><w:spacing w:before="0" w:after="0" w:line="260" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Consolas"/><w:sz w:val="18"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="360"/><w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="D1D5DB"/></w:pBdr></w:pPr><w:rPr><w:i/><w:color w:val="6B7280"/></w:rPr></w:style>
</w:styles>`
}

function buildDocumentXml(bodyXml) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyXml}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>
  </w:body>
</w:document>`
}

function buildCoreXml(title, createdAt) {
  const stamp = createdAt.toISOString().replace(/\.\d{3}Z$/, 'Z')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(title)}</dc:title>
  <dc:creator>Artificer</dc:creator>
  <cp:lastModifiedBy>Artificer</cp:lastModifiedBy>
  <dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${stamp}</dcterms:modified>
</cp:coreProperties>`
}

export function buildDocx(markdown, { title = 'Artificer 导出', createdAt = new Date() } = {}) {
  const date = createdAt instanceof Date ? createdAt : new Date(createdAt)
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`
  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`
  const appXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
  <Application>Artificer</Application>
  <AppVersion>1.0</AppVersion>
</Properties>`
  return createZip([
    { name: '[Content_Types].xml', content: contentTypes },
    { name: '_rels/.rels', content: rootRels },
    { name: 'word/document.xml', content: buildDocumentXml(markdownToWordXml(markdown)) },
    { name: 'word/styles.xml', content: buildStylesXml() },
    { name: 'word/_rels/document.xml.rels', content: documentRels },
    { name: 'docProps/core.xml', content: buildCoreXml(title, date) },
    { name: 'docProps/app.xml', content: appXml }
  ], date)
}
