// Adding a language = one line here (+ its fixture directory tests/metamorphic/fixtures/<language>/{base,edit}).
// The value is the line-comment prefix: the only syntax the harness needs.
export const COMMENT_PREFIX: Readonly<Record<string, string>> = { typescript: '//', python: '#', rust: '//' };
