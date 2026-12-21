/**
 * One Material Symbols Rounded glyph, the icon language Antigravity uses.
 * The variable font is served from public/fonts; the class lives in
 * app/dartbin-theme.css.
 */
export function MaterialIcon({
  name,
  size = 18,
  fill = false,
  className,
  style,
}: {
  name: string;
  size?: number;
  fill?: boolean;
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <span
      aria-hidden="true"
      className={className ? `db-symbol ${className}` : "db-symbol"}
      data-fill={fill ? "1" : undefined}
      style={{ fontSize: size, ...style }}
    >
      {name}
    </span>
  );
}
