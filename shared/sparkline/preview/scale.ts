// Match sparklinePath’s 1px inset on the 0–100% CPU scale.
export const height = 48;
export const pointTop = (reading: number) => `${((1 + (height - 2) * (1 - reading / 100)) / height) * 100}%`;
