import type { CheckResult } from '../api/review';

/**
 * The complete check list for one section. Every check is rendered (no
 * "hidden" counts): the summary is derived from the same array the list
 * maps over, so blocking/advisory totals can never disagree with the rows.
 */
export function SectionChecks({ checks }: { checks: CheckResult[] }) {
  const blocking = checks.filter((check) => check.severity === 'blocking').length;
  const advisory = checks.length - blocking;

  return (
    <div className="section-checks" aria-label="Section checks">
      <p className="section-checks-summary">
        {checks.length} {checks.length === 1 ? 'check' : 'checks'} · {blocking}{' '}
        blocking · {advisory} advisory
      </p>
      {checks.length === 0 ? (
        <p className="muted">No checks are defined for this section.</p>
      ) : (
        <ul className="section-checks-list">
          {checks.map((check) => (
            <li
              key={check.id}
              className={`section-check is-${check.severity} is-${check.status}`}
            >
              <span className="section-check-status">{check.status}</span>
              <span className="section-check-severity">{check.severity}</span>
              <span className="section-check-message">{check.message}</span>
              <span className="section-check-block">{check.blockId}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
