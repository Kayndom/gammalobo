import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { supabase } from '../lib/supabase'

const money = value => `₦${Number(value || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export default function RolloverConsent() {
  const { token } = useParams()
  const [proposal, setProposal] = useState(null)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [message, setMessage] = useState('')
  const [decision, setDecision] = useState('')

  useEffect(() => {
    let active = true
    async function load() {
      const { data, error } = await supabase.functions.invoke('rollover-consent', {
        body: { action: 'load', token },
      })
      if (!active) return
      if (error || !data?.proposal) setMessage(data?.error || 'This consent link is invalid or has expired.')
      else setProposal(data.proposal)
      setLoading(false)
    }
    load()
    return () => { active = false }
  }, [token])

  async function respond(action) {
    if (submitting || !proposal) return
    const accepted = action === 'accept'
    const confirmed = window.confirm(accepted
      ? 'I have reviewed the amounts, interest rate and repayment structure. Do you want to accept this proposed rollover?'
      : 'Do you want to decline this rollover proposal? Your existing debt will remain outstanding.')
    if (!confirmed) return
    setSubmitting(true)
    setMessage('')
    const { data, error } = await supabase.functions.invoke('rollover-consent', {
      body: { action, token },
    })
    if (error || !data?.success) {
      setMessage(data?.error || error?.message || 'We could not record your response.')
    } else {
      setDecision(data.status)
      setMessage(data.message)
      setProposal(null)
    }
    setSubmitting(false)
  }

  if (loading) return <main className="min-h-screen bg-slate-950 flex items-center justify-center p-5"><p className="text-white text-sm">Loading your proposal…</p></main>

  return (
    <main className="min-h-screen bg-slate-950 text-slate-900 flex items-center justify-center p-4 sm:p-6">
      <section className="w-full max-w-xl bg-white rounded-2xl shadow-2xl overflow-hidden">
        <header className="bg-slate-900 text-white p-6 sm:p-8">
          <p className="text-xs tracking-[.2em] font-bold text-slate-300">REGNUM VENTURES</p>
          <h1 className="text-2xl font-black mt-3">Loan rollover proposal</h1>
          <p className="text-sm text-slate-300 mt-2">Please review the proposed settlement and new repayment terms before making your decision.</p>
        </header>
        <div className="p-5 sm:p-8 space-y-5">
          {proposal ? <>
            <div className="rounded-xl border border-slate-200 p-4 space-y-3">
              <div className="flex justify-between text-sm"><span className="text-slate-500">Unpaid principal</span><strong>{money(proposal.unpaid_principal)}</strong></div>
              <div className="flex justify-between text-sm"><span className="text-slate-500">Unpaid earned interest</span><strong>{money(proposal.unpaid_earned_interest)}</strong></div>
              <div className="flex justify-between text-sm"><span className="text-slate-500">Accrued penalties</span><strong>{money(proposal.accrued_penalties)}</strong></div>
              <div className="border-t pt-3 flex justify-between gap-3"><span className="font-bold">Proposed new principal</span><strong className="text-lg">{money(proposal.proposed_principal)}</strong></div>
            </div>
            <div className="rounded-xl bg-slate-50 p-4 space-y-2">
              <p className="text-xs uppercase tracking-wide text-slate-500 font-bold">Proposed new terms</p>
              <p className="text-sm"><strong>Structure:</strong> {proposal.proposed_structure === 'multi_term' ? `Multi-term · ${proposal.proposed_term_months} months` : 'Single-term · 1 month'}</p>
              <p className="text-sm"><strong>Interest:</strong> {proposal.proposed_interest_rate}% {proposal.proposed_structure === 'multi_term' ? 'per month, flat on the proposed principal' : 'for the single term'}</p>
              <p className="text-sm"><strong>New interest amount:</strong> {money(Number(proposal.proposed_principal) * Number(proposal.proposed_interest_rate) / 100 * (proposal.proposed_structure === 'multi_term' ? Number(proposal.proposed_term_months) : 1))}</p>
              <p className="text-sm"><strong>Estimated total repayment:</strong> {money(Number(proposal.proposed_principal) * (1 + Number(proposal.proposed_interest_rate) / 100 * (proposal.proposed_structure === 'multi_term' ? Number(proposal.proposed_term_months) : 1)))}</p>
            </div>
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-relaxed text-amber-900">
              By accepting, you agree that the unpaid principal, unpaid earned interest and accrued penalties listed above will become the principal of a new loan. New interest will accrue on that new principal. This rollover is not a cash disbursement. The original loan record remains in REGNUM's history.
            </div>
            <p className="text-xs text-slate-500">Accepting this proposal records your consent. REGNUM must still review and confirm the rollover. Until that happens, your original debt remains outstanding.</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button disabled={submitting} onClick={() => respond('decline')} className="rounded-xl border border-slate-300 py-3 text-sm font-bold text-slate-700 disabled:opacity-50">{submitting ? 'Please wait…' : 'Decline proposal'}</button>
              <button disabled={submitting} onClick={() => respond('accept')} className="rounded-xl bg-slate-900 py-3 text-sm font-bold text-white disabled:opacity-50">{submitting ? 'Submitting…' : 'I accept these terms'}</button>
            </div>
          </> : <div className="rounded-xl bg-slate-50 p-5 text-sm leading-relaxed" role="status">{message || (decision === 'borrower_accepted' ? 'Your acceptance has been recorded.' : 'Your response has been recorded.')}</div>}
          {proposal && message && <p className="text-sm text-red-600" role="alert">{message}</p>}
          <p className="text-[11px] text-slate-400 text-center">If you have questions about these figures, contact REGNUM before responding.</p>
        </div>
      </section>
    </main>
  )
}
