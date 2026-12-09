export function manifestToYaml(value: unknown): string {
  const lines: string[] = [];
  emitTop(value, lines);
  return lines.join('\n') + '\n';
}

function emitTop(value: unknown, lines: string[]): void {
  if (isMapping(value)) {
    if (Object.entries(value).some(([, entryValue]) => entryValue !== undefined)) {
      emitMapping(value, 0, lines);
    } else {
      lines.push('{}');
    }
    return;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push('[]');
    } else {
      emitSequence(value, 0, lines);
    }
    return;
  }

  const rendered = scalar(value, 2);
  if ('inline' in rendered) {
    lines.push(rendered.inline);
  } else {
    lines.push(rendered.block.header, ...rendered.block.lines);
  }
}

function emitMapping(map: Record<string, unknown>, indent: number, lines: string[]): void {
  const pad = ' '.repeat(indent);
  for (const [key, value] of Object.entries(map)) {
    if (value === undefined) continue;
    emitEntry(value, indent + 2, `${pad}${keyLabel(key)}:`, lines);
  }
}

function emitSequence(items: unknown[], indent: number, lines: string[]): void {
  const pad = ' '.repeat(indent);
  for (const item of items) {
    if (isMapping(item)) {
      const entries = Object.entries(item).filter(([, value]) => value !== undefined);
      if (entries.length > 0) {
        for (const [index, [key, value]] of entries.entries()) {
          const head =
            index === 0
              ? `${pad}- ${keyLabel(key)}:`
              : `${' '.repeat(indent + 2)}${keyLabel(key)}:`;
          emitEntry(value, indent + 4, head, lines);
        }
        continue;
      }
    }

    emitEntry(item, indent + 2, `${pad}-`, lines);
  }
}

function emitEntry(value: unknown, childIndent: number, head: string, lines: string[]): void {
  if (isMapping(value)) {
    if (Object.entries(value).some(([, entryValue]) => entryValue !== undefined)) {
      lines.push(head);
      emitMapping(value, childIndent, lines);
    } else {
      lines.push(`${head} {}`);
    }
    return;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${head} []`);
    } else {
      lines.push(head);
      emitSequence(value, childIndent, lines);
    }
    return;
  }

  const rendered = scalar(value, childIndent);
  if ('inline' in rendered) {
    lines.push(`${head} ${rendered.inline}`);
  } else {
    lines.push(`${head} ${rendered.block.header}`, ...rendered.block.lines);
  }
}

function scalar(
  value: unknown,
  indent: number,
): {inline: string} | {block: {header: string; lines: string[]}} {
  if (value === null || value === undefined) return {inline: 'null'};
  if (typeof value === 'boolean') return {inline: String(value)};
  if (typeof value === 'number') {
    return {inline: Number.isFinite(value) ? String(value) : 'null'};
  }
  if (typeof value !== 'string') return {inline: 'null'};

  const endsWithNewline = value.endsWith('\n');
  const contentLines = endsWithNewline ? value.split('\n').slice(0, -1) : value.split('\n');
  const canUseBlock =
    value.includes('\n') &&
    !value.includes('\r') &&
    !value.includes('\t') &&
    !value.startsWith('\n') &&
    !value.endsWith('\n\n') &&
    contentLines.every((line) => !line.startsWith(' ') && !line.endsWith(' ')) &&
    contentLines.some((line) => line !== '');
  if (canUseBlock) {
    const pad = ' '.repeat(indent);
    return {
      block: {
        header: endsWithNewline ? '|' : '|-',
        lines: contentLines.map((line) => (line === '' ? '' : pad + line)),
      },
    };
  }

  return {inline: plainString(value) ?? JSON.stringify(value)};
}

function keyLabel(key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) && plainString(key) !== null
    ? key
    : JSON.stringify(key);
}

function plainString(value: string): string | null {
  if (
    value === '' ||
    value === '...' ||
    value.trim() !== value ||
    /[\n\r\t]/.test(value) ||
    !/^[A-Za-z0-9_./]/.test(value) ||
    value.includes(': ') ||
    value.includes(' #') ||
    value.endsWith(':') ||
    value.endsWith('#') ||
    /^(?:true|false|null|~|yes|no|on|off|y|n)$/i.test(value) ||
    /^[-+]?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|\.(?:inf|nan))$/i.test(
      value,
    )
  ) {
    return null;
  }
  return value;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
