/* ─── Union office: club signups waiting for approval ───
 *
 * A club that registers itself through the tenant's signup link is not created straight away
 * (security plan Task 1.2). Its signup waits here, and the rep's login has no access until an
 * admin approves it: Approve writes the club and gives the rep their club; Reject writes no
 * club and removes the login (unless the person already had an account).
 *
 * Approve stays disabled until the rep has confirmed their email by signing in once with the
 * emailed code ("Email confirmed"). Both actions ask for a confirm; a repeat click is harmless
 * (the server answers it as a replay).
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Btn, Modal, ModalCancelBtn, Pill } from './atoms';
import { ApiError, approveClubSignup, listClubSignups, rejectClubSignup } from './api';
import { fmtDate } from './CaptainsReport';
import { qk } from './query';
import { useVertical } from './branding';
import type { PendingClubSignup } from './types';

type Decision = { row: PendingClubSignup; action: 'approve' | 'reject' };

/** What a refused decision says (codes from POST /admin/club-signups/:clubId/*). */
export function decisionErrorMessage(err: unknown): string {
  const code = err instanceof ApiError ? err.code : undefined;
  if (code === 'email_unconfirmed')
    return 'The rep has not confirmed their email yet. They need to sign in once with the code we email them.';
  if (code === 'name_taken')
    return 'Another club now has this name or id. Reject this signup, or rename the other club first.';
  if (code === 'signup_rejected') return 'This signup was already rejected.';
  if (code === 'signup_approved') return 'This signup was already approved.';
  if (code === 'signup_changed')
    return 'This signup changed since you opened it (it was filed again, or decided by someone else). Check it again before you decide.';
  if (code === 'tenant_erasing') return 'This union is being erased, so no signup can be approved.';
  return err instanceof Error && err.message ? err.message : 'Could not save. Please try again.';
}

export function AdminClubSignupsTable({ rows }: { rows: PendingClubSignup[] }) {
  const qc = useQueryClient();
  const t = useVertical().terms;
  const [deciding, setDeciding] = useState<Decision | null>(null);
  const [error, setError] = useState('');

  const decide = useMutation({
    mutationFn: ({ row, action }: Decision): Promise<{ clubId: string; replayed?: boolean }> =>
      action === 'approve' ? approveClubSignup(row.clubId) : rejectClubSignup(row.clubId),
    onSuccess: (_res, { action }) => {
      setDeciding(null);
      setError('');
      qc.invalidateQueries({ queryKey: qk.clubSignups() });
      if (action === 'approve') qc.invalidateQueries({ queryKey: qk.clubs() });
    },
    onError: (err, { action }) => {
      setDeciding(null);
      setError(decisionErrorMessage(err));
      qc.invalidateQueries({ queryKey: qk.clubSignups() });
      // An approve can fail after it wrote the club (e.g. while closing the signup).
      if (action === 'approve') qc.invalidateQueries({ queryKey: qk.clubs() });
    },
  });

  const alert = error ? (
    <div className="rp-validation" role="alert" style={{ marginBottom: 12 }}>
      {error}
    </div>
  ) : null;

  // A failed decision stays visible even when it emptied the queue.
  if (!rows.length)
    return (
      <>
        {alert}
        <div className="ump-none">No {t.club} signups are waiting for approval.</div>
      </>
    );

  return (
    <>
      {alert}
      <div className="tbl-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <th>{t.Club}</th>
              <th>Rep</th>
              <th>Submitted</th>
              <th>Email</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.clubId}>
                <td data-label={t.Club}>
                  <div style={{ fontWeight: 700 }}>{r.clubName}</div>
                  <div className="ump-sub">{r.district}</div>
                </td>
                <td data-label="Rep">
                  {r.repName}
                  <div className="ump-sub">
                    {r.repEmail}
                    {r.repCell ? ` · ${r.repCell}` : ''}
                  </div>
                </td>
                <td data-label="Submitted">{fmtDate(r.submittedAt)}</td>
                <td data-label="Email">
                  {r.emailConfirmed ? (
                    <Pill tone="teal">Email confirmed</Pill>
                  ) : (
                    <Pill tone="gold">Waiting for sign-in</Pill>
                  )}
                </td>
                <td data-label="Actions">
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <Btn
                      size="sm"
                      tone="ink"
                      disabled={decide.isPending || !r.emailConfirmed}
                      aria-label={`Approve — ${r.clubName}`}
                      title={
                        r.emailConfirmed
                          ? undefined
                          : 'The rep must sign in once with the emailed code first'
                      }
                      onClick={() => setDeciding({ row: r, action: 'approve' })}
                    >
                      Approve
                    </Btn>
                    <Btn
                      size="sm"
                      disabled={decide.isPending || r.status !== 'pending'}
                      aria-label={`Reject — ${r.clubName}`}
                      onClick={() => setDeciding({ row: r, action: 'reject' })}
                    >
                      Reject
                    </Btn>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {deciding && (
        <Modal
          eyebrow={`${t.Club} signups`}
          title={
            deciding.action === 'approve'
              ? `Approve ${deciding.row.clubName}?`
              : `Reject ${deciding.row.clubName}?`
          }
          maxWidth={520}
          onClose={() => setDeciding(null)}
          footer={
            <>
              <ModalCancelBtn tone="outline">Cancel</ModalCancelBtn>
              <Btn tone="ink" disabled={decide.isPending} onClick={() => decide.mutate(deciding)}>
                {deciding.action === 'approve' ? 'Yes, approve' : 'Yes, reject'}
              </Btn>
            </>
          }
        >
          <p className="ph-desc">
            {deciding.action === 'approve'
              ? `${deciding.row.clubName} is added as a ${t.club}, and ${deciding.row.repName} (${deciding.row.repEmail}) can manage it from their next sign-in.`
              : `No ${t.club} is created. ${deciding.row.repName}'s login is removed unless they already had an account. This cannot be undone; they can sign up again with the link.`}
          </p>
        </Modal>
      )}
    </>
  );
}

export function AdminClubSignupsView() {
  const t = useVertical().terms;
  const query = useQuery({ queryKey: qk.clubSignups(), queryFn: listClubSignups });
  return (
    <div>
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">Union office / {t.Club} signups</div>
          <h1 className="ph-title">
            {t.Club} <em>signups</em>
          </h1>
          <p className="ph-desc">
            {t.Club}s that registered through the signup link wait here until you approve them.
            Approve once the rep has confirmed their email by signing in.
          </p>
        </div>
      </div>
      {query.isLoading ? (
        <div className="cr-section-sub">Loading…</div>
      ) : query.error ? (
        <div className="rp-validation" role="alert">
          Could not load the {t.club} signups.
        </div>
      ) : (
        <AdminClubSignupsTable rows={query.data ?? []} />
      )}
    </div>
  );
}
