/* Форматирование сообщений. Telegram отдаёт его двумя способами:

   - rich_message (Bot API 10.1+): дерево блоков, внутри них дерево фрагментов текста;
   - text + entities у обычных сообщений: плоский текст и диапазоны стилей.

   Оба приводим к одному виду — простому JSON, который окно собирает в DOM:
     блок:   { type: 'p' | 'h', inline } | { type: 'pre', text } | { type: 'hr' }
             { type: 'quote', blocks } | { type: 'list', items: [{ marker, blocks }] }
             { type: 'table', caption, rows: [[{ inline, header }]] }
     inline: массив из строк и { tag, children }

   HTML здесь нарочно не строим: текст чужой, а в окне включён nodeIntegration,
   так что innerHTML с ним был бы выполнением чужого кода. Неизвестный тип не
   роняет разбор: Telegram добавляет новые, и почти у всех есть text или blocks. */

const TAGS = {
  bold: 'b',
  italic: 'i',
  underline: 'u',
  strikethrough: 's',
  code: 'code',
  marked: 'mark',
  subscript: 'sub',
  superscript: 'sup'
};

const MEDIA = {
  photo: '[фото]',
  video: '[видео]',
  animation: '[гиф]',
  audio: '[аудио]',
  voice_note: '[голосовое]',
  map: '[карта]'
};

/* ── rich_message ───────────────────────────────────────────────────────── */

/* RichText — это строка, массив RichText или объект с полем text. */
function inline(rich) {
  if (rich === null || rich === undefined) return [];
  if (typeof rich === 'string') return rich ? [rich] : [];
  if (Array.isArray(rich)) return rich.flatMap(inline);
  switch (rich.type) {
    case 'custom_emoji': return inline(rich.alternative_text);
    case 'mathematical_expression': return [{ tag: 'code', children: inline(rich.expression) }];
    case 'button': return rich.button ? inline(rich.button.text) : [];
  }
  const children = inline(rich.text);
  const tag = TAGS[rich.type];
  return tag && children.length ? [{ tag, children }] : children;
}

const flat = nodes => nodes.map(node => typeof node === 'string' ? node : flat(node.children)).join('');
const paragraph = (rich, type = 'p') => {
  const nodes = inline(rich);
  return nodes.length ? [{ type, inline: nodes }] : [];
};

function listItem(item) {
  const box = item.has_checkbox ? (item.is_checked ? '[x] ' : '[ ] ') : '';
  return { marker: box + (item.label || ''), blocks: richBlocks(item.blocks) };
}

function one(block) {
  if (!block) return [];
  const caption = paragraph(block.caption);
  if (MEDIA[block.type]) return [{ type: 'p', inline: [MEDIA[block.type]] }, ...caption];

  switch (block.type) {
    case 'heading': return paragraph(block.text, 'h');
    case 'pre': return [{ type: 'pre', text: flat(inline(block.text)) }];
    case 'divider': return [{ type: 'hr' }];
    case 'anchor': return [];
    case 'mathematical_expression': return [{ type: 'pre', text: block.expression || '' }];
    case 'list': return [{ type: 'list', items: (block.items || []).map(listItem) }];
    case 'table': return [{
      type: 'table',
      caption: inline(block.caption),
      rows: (block.cells || []).map(row => row.map(cell => ({
        inline: inline(cell.text),
        header: Boolean(cell.is_header)
      })))
    }];
    case 'details': return [...paragraph(block.summary, 'h'), ...richBlocks(block.blocks)];
    case 'buttons': return paragraph((block.buttons || []).flatMap((button, i) =>
      i ? [' | ', button.text] : [button.text]));
    case 'document': {
      const name = block.document && block.document.file_name;
      return [{ type: 'p', inline: ['[файл: ' + (name || '') + ']'] }, ...caption];
    }
    case 'blockquote': return [{ type: 'quote', blocks: [...richBlocks(block.blocks), ...paragraph(block.credit)] }];
    case 'expandable_blockquote':
    case 'pullquote': return [{ type: 'quote', blocks: [...paragraph(block.text), ...paragraph(block.credit)] }];
    default:      // paragraph, footer, thinking, collage, slideshow и новые типы
      return [...paragraph(block.text), ...richBlocks(block.blocks), ...caption];
  }
}

function richBlocks(list) {
  return (list || []).flatMap(one);
}

/* ── text + entities ────────────────────────────────────────────────────── */

/* Срез [from, to) с применёнными стилями. Смещения entities считаются в единицах
   UTF-16, как и индексы строк в JS, так что slice здесь точен и на эмодзи. */
function sliceInline(text, entities, from, to) {
  const cuts = new Set([from, to]);
  for (const e of entities) {
    if (e.offset > from && e.offset < to) cuts.add(e.offset);
    if (e.offset + e.length > from && e.offset + e.length < to) cuts.add(e.offset + e.length);
  }
  const points = [...cuts].sort((a, b) => a - b);
  const nodes = [];
  for (let i = 0; i < points.length - 1; i++) {
    const [a, b] = [points[i], points[i + 1]];
    let node = text.slice(a, b);
    for (const e of entities) {
      if (e.offset <= a && e.offset + e.length >= b) node = { tag: TAGS[e.type], children: [node] };
    }
    nodes.push(node);
  }
  return nodes;
}

/* Форматирования нет — возвращаем null: такому сообщению хватит обычного текста. */
function entityBlocks(text, entities) {
  const styled = (entities || []).filter(e => TAGS[e.type]);
  const sections = (entities || [])
    .filter(e => e.type === 'pre' || e.type === 'blockquote' || e.type === 'expandable_blockquote')
    .sort((a, b) => a.offset - b.offset);
  if (!styled.length && !sections.length) return null;

  const between = (from, to) => {
    // перевод строки на стыке с блоком уже выражен самим блоком
    while (from < to && text[from] === '\n') from++;
    while (to > from && text[to - 1] === '\n') to--;
    return from < to ? [{ type: 'p', inline: sliceInline(text, styled, from, to) }] : [];
  };

  const blocks = [];
  let at = 0;
  for (const section of sections) {
    const end = section.offset + section.length;
    if (section.offset < at) continue;     // вложенные блоки Telegram не допускает, но не падаем
    blocks.push(...between(at, section.offset));
    blocks.push(section.type === 'pre'
      ? { type: 'pre', text: text.slice(section.offset, end) }
      : { type: 'quote', blocks: between(section.offset, end) });
    at = end;
  }
  blocks.push(...between(at, text.length));
  return blocks;
}

module.exports = { richBlocks, entityBlocks };
