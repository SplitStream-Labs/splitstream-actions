// Secret values are read from the environment, never hardcoded.
export const password = process.env.DB_PASSWORD ?? '';
export const apiKey = process.env.API_KEY;
const placeholderSecretKey = 'SXXXX';
export const passwordLabel = 'Password:';
export function evaluate(expression: string): number {
  return Number(expression);
}
export const evalCount = 0;
export const decoded = Buffer.from('aGVsbG8=', 'base64').toString('utf8');
export const url = 'https://example.test/import';
export const keyLabel = 'BEGIN PUBLIC KEY';
export { placeholderSecretKey };
