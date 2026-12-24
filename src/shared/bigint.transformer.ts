export const bigintTransformer = {
  to: (v: bigint | null | undefined) => (v == null ? null : v.toString()),
  from: (v: string | null | undefined) => (v == null ? null : BigInt(v)),
};
