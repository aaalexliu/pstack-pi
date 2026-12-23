export const shQuote = (value: string) =>
  /^[\w@%+:,./-][\w@%+=:,./-]*$/.test(value)
    ? value
    : /^[^"$`\\!]*$/.test(value)
      ? `"${value}"`
      : `'${value.replaceAll("'", `'\\''`)}'`;

export const exactSession = (key: string) => `=${key}`;
