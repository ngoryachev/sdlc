import { Fragment } from 'react';
import { pathSegments } from '../lib/paths.js';

/**
 * A path, branch name or URL that may wrap only after a `/` (a `<wbr>` between the pieces). A single piece longer than
 * the line still breaks, as a last resort (`.path`); the full value is in the tooltip.
 */
export function PathText({ value, className }: { value: string; className?: string }) {
  return (
    <span className={className ? `path ${className}` : 'path'} title={value}>
      {pathSegments(value).map((p, i) => <Fragment key={i}>{i > 0 && <wbr />}{p}</Fragment>)}
    </span>
  );
}
