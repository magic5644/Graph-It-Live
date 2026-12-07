/**
 * Text from a file or a config, written so a Markdown viewer shows it as typed: no table break, HTML, link, image
 * or @mention can start from it. Pure, shared by the CLI and MCP renderers.
 */

/** One line of literal text for a table cell or list item; code spans a caller builds stay as written. */
export function markdownLiteral(value: string): string {
  return value
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\x00-\x1F\x7F]+/g, " ")
    .replaceAll("\\", "\\\\")
    .replaceAll(/[|<>[\]()!]/g, (char) => `\\${char}`)
    .replaceAll("@", "@​");
}

/** A terminal line starting with `::` would be read by a CI log as a workflow command: a space breaks it. */
export function defuseCommand(line: string): string {
  return line.replace(/^(\s*):{2}/, "$1: :");
}
