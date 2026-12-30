export default function BrandMark({ compact = false }: { compact?: boolean }) {
  const size = compact ? 24 : 30;
  return (
    <img
      className={`brand-mark${compact ? " compact" : ""}`}
      src="/favicon.svg"
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
    />
  );
}
