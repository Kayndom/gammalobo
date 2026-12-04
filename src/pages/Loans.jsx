import { useState, useEffect, useRef } from 'react'
import MainLayout from '../layouts/MainLayout'
import { supabase } from '../lib/supabase'
import { logLoanToSheets, logPaymentToSheets } from '../lib/sheets'

function getRecordedPaymentCycle(loan, instalment) {
  const explicitCycle = Number(instalment.rollover_number || 0)
  if (explicitCycle > 0) return explicitCycle
  const logs = loan.loan_logs || []
  const matchingLogs = logs.filter(log =>
    log.activity_type === 'payment' &&
    Math.abs(Number(log.amount || 0) - Number(instalment.amount_paid || 0)) < 0.02
  )
  if (!matchingLogs.length) return null
  const cycles = [...new Set(matchingLogs.map(log =>
    logs.filter(event => event.activity_type === 'rollover' && new Date(event.created_at) < new Date(log.created_at)).length
  ))]
  return cycles.length === 1 ? cycles[0] : null
}

function LoanLedger({ loanId, loan, onPrint }) {
  const [logs, setLogs] = useState([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    async function fetchLogs() {
      const { data } = await supabase
        .from('loan_logs')
        .select('*')
        .eq('loan_id', loanId)
        .order('created_at', { ascending: true })
      if (data) setLogs(data)
      setLoading(false)
    }
    fetchLogs()
  }, [loanId])

  const activityStyles = {
    disbursement: { color: '#1e3a5f', bg: '#eff6ff', label: '🏦 Loan Disbursed' },
    penalty_payment: { color: '#0f766e', bg: '#f0fdfa', label: 'Penalty Payment' },
    penalty_waiver: { color: '#64748b', bg: '#f1f5f9', label: 'Penalty Waiver' },
    penalty_outstanding: { color: '#c2410c', bg: '#fff7ed', label: 'Penalty Outstanding' },
    rollover_transfer: { color: '#7c3aed', bg: '#f5f3ff', label: 'Rollover Transfer' },
    rollover_origin: { color: '#7c3aed', bg: '#f5f3ff', label: 'Rollover Origin' },
    payment: { color: '#16a34a', bg: '#f0fdf4', label: '💳 Payment Received' },
    settled: { color: '#16a34a', bg: '#f0fdf4', label: '✅ Loan Settled' },
    overdue: { color: '#dc2626', bg: '#fef2f2', label: '⚠️ Loan Overdue' },
    rollover: { color: '#ea580c', bg: '#fff7ed', label: '🔄 Loan Rolled Over' },
  }

  return (
    <div className="border-t pt-4">
      <div className="flex justify-between items-center mb-3">
        <div><h3 className="text-sm font-bold text-gray-700">Loan Ledger</h3><p className="text-[11px] text-slate-500 mt-1">{loan.loan_type === 'multi_term' ? `MULTI-TERM · ${loan.term_months || loan.term_instalments?.length || '—'} MONTHS · ${loan.monthly_interest_rate ?? loan.interest_rate}% MONTHLY` : 'SINGLE-TERM'}</p></div>
        <button
          onClick={onPrint}
          className="text-xs px-3 py-1 rounded-lg font-semibold"
          style={{ background: '#f1f5f9', color: '#1e3a5f' }}
        >
          Print Ledger
        </button>
      </div>
      {loading ? (
        <p className="text-xs text-gray-400">Loading ledger...</p>
      ) : logs.length === 0 ? (
        <p className="text-xs text-gray-400">No activity logged yet.</p>
      ) : (
        <div className="space-y-2">
          {logs.map((log) => {
            const style = activityStyles[log.activity_type] || { color: '#64748b', bg: '#f8fafc', label: log.activity_type }
            return (
              <div key={log.id} className="rounded-xl p-3" style={{ background: style.bg }}>
                <div className="flex justify-between items-start mb-1">
                  <p className="text-xs font-bold" style={{ color: style.color }}>{style.label}</p>
                  <p className="text-xs text-gray-400">
                    {new Date(log.created_at).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}
                  </p>
                </div>
                <p className="text-xs text-gray-600 leading-relaxed">{log.description}</p>
                <p className="text-xs font-bold mt-1" style={{ color: style.color }}>
                  Balance: ₦{Number(log.balance_after).toLocaleString()}
                </p>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export default function Loans() {
  const [loans, setLoans] = useState([])
  const [loading, setLoading] = useState(true)
  const [selectedLoan, setSelectedLoan] = useState(null)
  const [instalment, setInstalment] = useState({ amount: '', date: '', note: '' })
  const [penaltyPayment, setPenaltyPayment] = useState({ amount: '', date: '', note: '' })
  const [recordingPenaltyPayment, setRecordingPenaltyPayment] = useState(false)
  const [adding, setAdding] = useState(false)
  const [message, setMessage] = useState('')
  const [approvedApps, setApprovedApps] = useState([])
  const [disbursing, setDisbursing] = useState(null)
  const [rollovers, setRollovers] = useState([])
  const [showRolloverForm, setShowRolloverForm] = useState(false)
  const [rolloverForm, setRolloverForm] = useState({ startDate: '', rate: '', duration: '' })
  const [rollingOver, setRollingOver] = useState(false)
  const [multiRolloverForm, setMultiRolloverForm] = useState({ structure: 'multi_term', months: '3', rate: '18' })
  const [creatingProposal, setCreatingProposal] = useState(false)
  const [consentLink, setConsentLink] = useState('')
  const [rolloverRequests, setRolloverRequests] = useState([])
  const [rolloverDashboardRequests, setRolloverDashboardRequests] = useState([])
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const repaymentLock = useRef(false)
  const rolloverLock = useRef(false)

  useEffect(() => { fetchLoans() }, [])

  useEffect(() => {
    let active = true
    async function loadRolloverDashboard() {
      const { data, error } = await supabase
        .from('multi_term_rollover_requests')
        .select('id,loan_id,request_number,status,proposed_structure,proposed_term_months,proposed_interest_rate,proposed_principal,consent_expires_at,created_at,consented_at,completed_loan_id')
        .order('created_at', { ascending: false })
      if (!active) return
      if (error) {
        console.error('Could not load rollover dashboard:', error)
        setRolloverDashboardRequests([])
      } else {
        setRolloverDashboardRequests(data || [])
      }
    }
    loadRolloverDashboard()
    return () => { active = false }
  }, [loans.length])

  async function fetchLoans() {
    await supabase.rpc('check_overdue_loans')
    await supabase.rpc('check_overdue_multi_term_loans')
    const { data } = await supabase
      .from('loans')
      .select(`*, applicants(*), guarantors(*), instalments(*), loan_logs(*)`)
      .order('created_at', { ascending: false })
    if (data) {
      const multiIds = data.filter(l => l.loan_type === 'multi_term').map(l => l.id)
      let schedules = []
      let penaltyEntries = []
      if (multiIds.length) {
        // Accrual is idempotent and runs when the admin opens Loans; the ledger
        // remains separate from scheduled principal and interest.
        for (const loanId of multiIds) {
          const { error: accrualError } = await supabase.rpc('accrue_multi_term_penalties', { p_loan_id: loanId })
          if (accrualError) console.error('Penalty accrual could not be refreshed:', accrualError)
        }
        const [{ data: rows, error: scheduleError }, { data: penalties, error: penaltyError }] = await Promise.all([
          supabase.from('loan_term_instalments').select('*').in('loan_id', multiIds).order('instalment_number'),
          supabase.from('loan_penalty_entries').select('*').in('loan_id', multiIds).order('effective_date'),
        ])
        if (scheduleError) console.error('Could not load multi-term schedules:', scheduleError)
        if (penaltyError) console.error('Could not load penalty entries:', penaltyError)
        schedules = rows || []
        penaltyEntries = penalties || []
      }
      setLoans(data.map(l => ({
        ...l,
        term_instalments: schedules.filter(s => s.loan_id === l.id).map(term => ({
          ...term,
          penalty_total: penaltyEntries.filter(entry => entry.term_instalment_id === term.id).reduce((sum, entry) => sum + Number(entry.amount || 0), 0),
        })),
        penalty_entries: penaltyEntries.filter(entry => entry.loan_id === l.id),
        penalty_total: penaltyEntries.filter(entry => entry.loan_id === l.id).reduce((sum, entry) => sum + Number(entry.amount || 0), 0),
      })))
    }
    setLoading(false)
  }

  useEffect(() => {
    async function fetchApproved() {
      const { data: allLoans } = await supabase.from('loans').select('application_id')
      const loanedAppIds = allLoans?.map(l => l.application_id) || []
      const { data: apps } = await supabase
        .from('applications')
        .select('*, applicants(*), guarantors(*)')
        .eq('status', 'approved')
      const unloanedApps = apps?.filter(a => !loanedAppIds.includes(a.id)) || []
      setApprovedApps(unloanedApps)
    }
    fetchApproved()
  }, [loans])

  useEffect(() => {
    let active = true
    async function loadMultiTermRequests() {
      if (!selectedLoan || selectedLoan.loan_type !== 'multi_term') {
        setRolloverRequests([])
        return
      }
      const { data, error } = await supabase
        .from('multi_term_rollover_requests')
        .select('id,loan_id,request_number,status,unpaid_principal,unpaid_earned_interest,accrued_penalties,proposed_principal,proposed_structure,proposed_term_months,proposed_interest_rate,consented_at,created_at,completed_loan_id')
        .eq('loan_id', selectedLoan.id)
        .order('request_number', { ascending: false })
      if (!active) return
      if (error) {
        console.error('Could not load rollover proposals:', error)
        setRolloverRequests([])
      } else {
        setRolloverRequests(data || [])
      }
    }
    loadMultiTermRequests()
    return () => { active = false }
  }, [selectedLoan?.id, selectedLoan?.loan_type])

  async function fetchRollovers(loanId) {
    const { data } = await supabase
      .from('rollovers')
      .select('*')
      .eq('loan_id', loanId)
      .order('rollover_number', { ascending: true })
    if (data) setRollovers(data)
  }

  async function createLoanFromApplication(app) {
    setDisbursing(app.id)
    const choice = { type: app.loan_structure === 'multi_term' ? 'multi' : 'single', months: Number(app.multi_term_months), rate: Number(app.custom_interest_rate ?? appSettings?.standard_interest_rate ?? 18) }
    if (choice.type === 'multi') {
      const months = choice.months
      const rate = choice.rate
      if (!Number.isInteger(months) || months < 1 || months > 12 || !Number.isFinite(rate) || rate < 0) {
        setMessage('Choose a valid term (1–12 months) and monthly interest rate.')
        setDisbursing(null)
        return
      }
      const { data: loanData, error: multiError } = await supabase.rpc('create_multi_term_loan', {
        p_application_id: app.id, p_monthly_interest_rate: rate, p_term_months: months,
      })
      if (multiError) {
        setMessage(`Multi-term disbursement failed: ${multiError.message}`)
        setDisbursing(null)
        return
      }
      const { data: schedules, error: scheduleError } = await supabase.from('loan_term_instalments').select('*').eq('loan_id', loanData.id).order('instalment_number')
      if (scheduleError) console.error('Loan created but schedule fetch failed:', scheduleError)
      await logLoanToSheets(loanData, app.applicants, app.guarantors)
      setMessage('Multi-term loan disbursed and monthly schedule created.')
      setDisbursing(null)
      await fetchLoans()
      return
    }
    const { data: settings } = await supabase.from('settings').select('*').single()
    const principal = app.loan_amount_requested
    const rate = app.custom_interest_rate || settings.standard_interest_rate
    const duration = app.custom_duration_days || settings.loan_duration_days
    const interest = (principal * rate) / 100
    const total = principal + interest
    const disbursedAt = new Date()
    const dueDate = new Date(disbursedAt)
    dueDate.setDate(dueDate.getDate() + duration)

    const { data: newLoan, error } = await supabase.from('loans').insert({
      application_id: app.id,
      applicant_id: app.applicant_id,
      guarantor_id: app.guarantor_id,
      principal,
      interest_rate: rate,
      interest_amount: interest,
      total_owed: total,
      amount_paid: 0,
      outstanding_balance: total,
      loan_type: 'standard',
      rollover_count: 0,
      disbursed_at: disbursedAt.toISOString(),
      due_date: dueDate.toISOString(),
      status: 'active',
    }).select().single()

    if (!error && newLoan) {
      await supabase.from('loan_logs').insert({
        loan_id: newLoan.id,
        activity_type: 'disbursement',
        description: `Loan disbursed to ${app.applicants?.full_name}. Principal: ₦${Number(principal).toLocaleString()}, Interest (${rate}%): ₦${Number(interest).toLocaleString()}, Total Owed: ₦${Number(total).toLocaleString()}, Due Date: ${dueDate.toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' })}`,
        amount: principal,
        balance_after: total,
      })
      await logLoanToSheets(newLoan, app.applicants, app.guarantors)
      fetchLoans()
    }
    setDisbursing(null)
  }

  async function addInstalment() {
    if (!instalment.amount || !instalment.date || !selectedLoan) return
    if (repaymentLock.current) return
    repaymentLock.current = true
    setAdding(true)
    setMessage('')
    const amount = parseFloat(instalment.amount.replace(/,/g, ''))
    if (!Number.isFinite(amount) || amount <= 0) {
      setMessage('Enter a valid payment amount')
      setAdding(false)
      repaymentLock.current = false
      return
    }

    const repaymentRpc = selectedLoan.loan_type === 'multi_term' ? 'record_multi_term_repayment' : 'record_loan_repayment'
    const { data: result, error } = await supabase.rpc(repaymentRpc, {
      p_loan_id: selectedLoan.id,
      p_amount: amount,
      p_payment_date: instalment.date,
      p_note: instalment.note || null,
    })

    if (error) {
      setMessage(`Payment was not recorded: ${error.message}`)
      setAdding(false)
      repaymentLock.current = false
      return
    }

    repaymentLock.current = false
    const payment = {
      id: result.instalment_id,
      amount_paid: amount,
      allocated_principal: Number(result.allocated_principal),
      allocated_interest: Number(result.allocated_interest),
      rollover_number: Number(result.rollover_number),
      payment_date: instalment.date,
      note: instalment.note,
    }

    await logPaymentToSheets({
      id: result.instalment_id,
      loan_id: selectedLoan.id,
      amount_paid: amount,
      payment_date: instalment.date,
      note: instalment.note,
      recorded_at: new Date().toISOString(),
    }, selectedLoan.applicants?.full_name)

    setInstalment({ amount: '', date: '', note: '' })
    setMessage('Payment recorded successfully')
    setAdding(false)
    if (selectedLoan.loan_type === 'multi_term') {
      const { data: scheduleRows } = await supabase.from('loan_term_instalments').select('*').eq('loan_id', selectedLoan.id).order('instalment_number')
      setSelectedLoan(prev => ({ ...prev, term_instalments: scheduleRows || [] }))
    }
    setSelectedLoan(prev => ({
      ...prev,
      amount_paid: Number(result.amount_paid),
      outstanding_balance: Number(result.outstanding_balance),
      status: result.status,
      instalments: [...(prev.instalments || []), payment],
    }))
    fetchLoans()
  }

  async function recordPenaltyPayment() {
    if (!selectedLoan || selectedLoan.loan_type !== 'multi_term' || recordingPenaltyPayment) return
    const amount = Number(String(penaltyPayment.amount).replace(/,/g, ''))
    if (!Number.isFinite(amount) || amount <= 0 || !penaltyPayment.date) {
      setMessage('Enter a valid penalty payment amount and date.')
      return
    }
    setRecordingPenaltyPayment(true)
    setMessage('')
    const { data, error } = await supabase.rpc('record_multi_term_penalty_payment', {
      p_loan_id: selectedLoan.id,
      p_amount: amount,
      p_payment_date: penaltyPayment.date,
      p_note: penaltyPayment.note || null,
    })
    setRecordingPenaltyPayment(false)
    if (error) {
      setMessage(`Penalty payment was not recorded: ${error.message}`)
      return
    }
    setPenaltyPayment({ amount: '', date: '', note: '' })
    setMessage(`Penalty payment recorded. Remaining penalties: ₦${Number(data.outstanding_penalties || 0).toLocaleString()}`)
    await fetchLoans()
  }

  async function waiveTermPenalty(term) {
    const entry = (selectedLoan?.penalty_entries || []).find(item =>
      item.term_instalment_id === term.id && ['accrual','adjustment'].includes(item.entry_type)
    )
    if (!entry || Number(term.penalty_total || 0) <= 0) {
      setMessage('No outstanding penalty entry was found for this instalment.')
      return
    }
    const reason = window.prompt('Enter the reason for waiving this instalment penalty:')
    if (!reason || !reason.trim()) return
    const amount = Number(term.penalty_total || 0)
    if (!window.confirm(`Waive ₦${amount.toLocaleString()} penalty for instalment ${term.instalment_number}?`)) return
    const { error } = await supabase.rpc('waive_multi_term_penalty', {
      p_entry_id: entry.id,
      p_amount: amount,
      p_reason: reason.trim(),
    })
    if (error) {
      setMessage(`Penalty waiver failed: ${error.message}`)
      return
    }
    setMessage('Penalty waiver recorded with an audit reason.')
    await fetchLoans()
  }

  async function createMultiTermRolloverProposal(loan, form) {
    const months = Number(form.months)
    const rate = Number(form.rate)
    if (!['single_term', 'multi_term'].includes(form.structure) ||
        (form.structure === 'multi_term' && (!Number.isInteger(months) || months < 1 || months > 12)) ||
        !Number.isFinite(rate) || rate < 0) {
      setMessage('Enter valid rollover structure, duration and interest rate.')
      return
    }
    if (creatingProposal) return
    setCreatingProposal(true)
    setMessage('')
    setConsentLink('')
    try {
      const token = crypto.randomUUID()
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
      const tokenHash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
      const { data, error } = await supabase.rpc('create_multi_term_rollover_request', {
        p_loan_id: loan.id,
        p_consent_token_hash: tokenHash,
        p_structure: form.structure,
        p_term_months: form.structure === 'multi_term' ? months : null,
        p_interest_rate: rate,
      })
      if (error) throw error
      const link = `${window.location.origin}/rollover-consent/${token}`
      setConsentLink(link)
      setRolloverRequests(prev => [{ ...data, consent_url: link }, ...prev])
      setMessage('Proposal created. Send the consent link to the borrower. The original loan remains unchanged until the borrower accepts and you approve.')
    } catch (error) {
      setMessage(`Could not create rollover proposal: ${error.message}`)
    } finally {
      setCreatingProposal(false)
    }
  }

  async function finalizeMultiTermRollover(requestId) {
    if (!window.confirm('Confirm that you have reviewed the borrower’s acceptance and the liability reconciliation. This creates a linked loan without disbursing cash.')) return
    setRollingOver(true)
    setMessage('')
    const { data, error } = await supabase.rpc('finalize_multi_term_rollover_request', { p_request_id: requestId })
    setRollingOver(false)
    if (error) {
      setMessage(`Final approval failed: ${error.message}`)
      return
    }
    setMessage(`Rollover completed. New loan: ${data.new_loan_id}. No cash was disbursed.`)
    setRolloverRequests(prev => prev.map(item => item.id === requestId ? { ...item, status: 'completed', completed_loan_id: data.new_loan_id } : item))
    await fetchLoans()
  }

  async function copyConsentLink() {
    if (!consentLink) return
    try {
      await navigator.clipboard.writeText(consentLink)
      setMessage('Borrower consent link copied.')
    } catch {
      setMessage('Copy failed. Select and copy the consent link manually.')
    }
  }

  async function handleRollover(loan, form) {
    const startDate = new Date(`${form.startDate}T12:00:00`)
    const rate = Number(form.rate)
    const duration = Number(form.duration)
    if (!form.startDate || Number.isNaN(startDate.getTime()) || !Number.isFinite(rate) || rate < 0 || !Number.isInteger(duration) || duration < 1) {
      setMessage('Enter a valid rollover start date, interest rate and duration.')
      return
    }

    if (rolloverLock.current) return
    rolloverLock.current = true
    setRollingOver(true)
    setMessage('')
    const { error } = await supabase.rpc('rollover_loan', {
      p_loan_id: loan.id,
      p_start_date: form.startDate,
      p_interest_rate: rate,
      p_duration_days: duration,
    })

    if (error) {
      setMessage(`Rollover failed: ${error.message}`)
      setRollingOver(false)
      rolloverLock.current = false
      return
    }

    rolloverLock.current = false
    setSelectedLoan(null)
    setRollovers([])
    setShowRolloverForm(false)
    setRollingOver(false)
    setMessage('Loan rolled over successfully.')
    await fetchLoans()
  }

  function getWhatsAppRolloverLink(loan, settings) {
    const rawPhone = loan.guarantors?.phone || ''
    const phone = rawPhone.startsWith('0') ? '234' + rawPhone.slice(1) : rawPhone
    const isMultiTerm = loan.loan_type === 'multi_term'
    const message = isMultiTerm
      ? `Hello ${loan.guarantors?.full_name}, the multi-term loan for ${loan.applicants?.full_name} on ${settings?.business_name || 'Regnum Ventures'} has been rolled over following the agreed process. The new loan carries monthly instalments. Outstanding amount: ₦${Number(loan.outstanding_balance).toLocaleString()}. You remain the guarantor under the new agreed terms.`
      : `Hello ${loan.guarantors?.full_name}, this is to notify you that the loan for ${loan.applicants?.full_name} on ${settings?.business_name || 'Regnum Ventures'} has been rolled over. A new loan term of ${settings?.loan_duration_days || 30} days has started at ${settings?.penalty_interest_rate || 20}% interest. Outstanding amount: ₦${Number(loan.outstanding_balance).toLocaleString()}. You remain the guarantor for this loan.`
    return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`
  }

  async function printReceipt(loan, payment) {
    const { data: settings } = await supabase.from('settings').select('*').single()
    const { data: appTerms } = await supabase.from('applications').select('loan_structure,multi_term_months').eq('id', loan.application_id).maybeSingle()
    const isMultiTerm = loan.loan_type === 'multi_term' || appTerms?.loan_structure === 'multi_term'
    const months = Number(loan.term_months || appTerms?.multi_term_months || 0)
    const receiptNo = `RCP-${Date.now().toString().slice(-6)}`
    const win = window.open('', '_blank')
    win.document.write(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Payment Receipt</title>
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          * { margin:0; padding:0; box-sizing:border-box; -webkit-print-color-adjust:exact !important; print-color-adjust:exact !important; }
          body { font-family:Arial,sans-serif; color:#111; background:white; display:flex; justify-content:center; padding:30px; }
          .receipt { width:380px; border:2px solid #1e3a5f; border-radius:14px; overflow:hidden; }
          .receipt-header { background:#1e3a5f; padding:20px; text-align:center; }
          .logo-circle { width:44px; height:44px; border-radius:10px; background:rgba(201,168,76,0.2); border:2px solid #c9a84c; display:flex; align-items:center; justify-content:center; color:#c9a84c; font-size:20px; font-weight:900; margin:0 auto 8px; }
          .receipt-title { color:white; font-size:17px; font-weight:900; }
          .receipt-sub { color:rgba(255,255,255,0.7); font-size:11px; margin-top:3px; }
          .receipt-body { padding:20px; }
          .receipt-no { text-align:center; background:#f8fafc; border-radius:6px; padding:7px; margin-bottom:16px; font-size:11px; color:#444; font-weight:700; letter-spacing:1px; }
          .amount-box { background:#f0fdf4; border:2px solid #86efac; border-radius:10px; padding:14px; text-align:center; margin-bottom:16px; }
          .amount-label { font-size:11px; color:#15803d; text-transform:uppercase; letter-spacing:0.5px; font-weight:700; }
          .amount-value { font-size:30px; font-weight:900; color:#15803d; margin-top:3px; }
          .row { display:flex; justify-content:space-between; align-items:center; padding:9px 0; border-bottom:1px dashed #e2e8f0; }
          .row:last-child { border-bottom:none; }
          .row-label { font-size:11px; color:#555; text-transform:uppercase; letter-spacing:0.5px; font-weight:600; }
          .row-value { font-size:12px; font-weight:700; color:#111; text-align:right; max-width:60%; }
          .outstanding-box { background:#fff7ed; border:1px solid #fed7aa; border-radius:7px; padding:11px; margin-top:14px; display:flex; justify-content:space-between; align-items:center; }
          .outstanding-label { font-size:11px; color:#c2410c; font-weight:700; text-transform:uppercase; }
          .outstanding-value { font-size:15px; font-weight:900; color:#c2410c; }
          .repay-box { background:#f0f9ff; border:1px solid #bae6fd; border-radius:7px; padding:11px; margin-top:10px; }
          .repay-title { font-size:10px; color:#0369a1; font-weight:700; text-transform:uppercase; margin-bottom:5px; }
          .repay-text { font-size:12px; color:#0c4a6e; font-weight:600; line-height:1.6; }
          .settled-box { background:#f0fdf4; border:1px solid #86efac; border-radius:7px; padding:11px; margin-top:10px; text-align:center; }
          .settled-text { font-size:13px; color:#15803d; font-weight:700; }
          .receipt-footer { background:#f8fafc; padding:14px; text-align:center; border-top:2px dashed #e2e8f0; margin-top:14px; }
          .footer-text { font-size:11px; color:#444; }
          .footer-bold { font-size:12px; font-weight:700; color:#1e3a5f; margin-top:3px; }
          @media print { body { padding:0; } .receipt { border:none; } @page { margin:5mm; } }
        </style>
      </head>
      <body>
        <div class="receipt">
          <div class="receipt-header">
            <div class="logo-circle">R</div>
            <div class="receipt-title">${settings.business_name}</div>
            <div class="receipt-sub">Payment Receipt</div>
          </div>
          <div class="receipt-body">
            <div class="receipt-no">RECEIPT NO: ${receiptNo}</div>
            <div class="amount-box">
              <div class="amount-label">Amount Paid</div>
              <div class="amount-value">₦${Number(payment.amount_paid).toLocaleString()}</div>
            </div>
            <div class="row">
              <div class="row-label">Borrower</div>
              <div class="row-value">${loan.applicants?.full_name}</div>
            </div>
            <div class="row">
              <div class="row-label">Phone</div>
              <div class="row-value">${loan.applicants?.phone}</div>
            </div>
            <div class="row">
              <div class="row-label">Payment Date</div>
              <div class="row-value">${new Date(payment.payment_date).toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' })}</div>
            </div>
            <div class="row">
              <div class="row-label">Loan Structure</div>
              <div class="row-value">${isMultiTerm ? `MULTI-TERM · ${months} MONTHS` : "SINGLE-TERM"}</div>
            </div>
            <div class="row">
              <div class="row-label">Loan Total</div>
              <div class="row-value">₦${Number(loan.total_owed).toLocaleString()}</div>
            </div>
            <div class="row">
              <div class="row-label">Interest Rate</div>
              <div class="row-value">${loan.interest_rate}%</div>
            </div>
            <div class="row">
              <div class="row-label">Current-cycle paid</div>
              <div class="row-value">₦${Number(loan.amount_paid).toLocaleString()}</div>
            </div>
            ${payment.note ? `<div class="row"><div class="row-label">Note</div><div class="row-value">${payment.note}</div></div>` : ''}
            <div class="outstanding-box">
              <div class="outstanding-label">Outstanding Balance</div>
              <div class="outstanding-value">₦${Number(loan.outstanding_balance).toLocaleString()}</div>
            </div>
            ${Number(loan.outstanding_balance) <= 0 ? `
            <div class="settled-box">
              <div class="settled-text">🎉 Loan Fully Repaid — Thank you!</div>
            </div>` : `
            <div class="repay-box">
              <div class="repay-title">Repay Remaining Balance To</div>
              <div class="repay-text">${settings.repayment_account_name}<br>${settings.repayment_bank} · ${settings.repayment_account_no}</div>
            </div>`}
          </div>
          <div class="receipt-footer">
            <div class="footer-text">Thank you for your payment</div>
            <div class="footer-bold">${settings.business_name}</div>
            <div class="footer-text" style="margin-top:3px;font-size:10px;">Generated: ${new Date().toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}</div>
          </div>
        </div>
        <script>window.onload = function() { window.print() }</script>
      </body>
      </html>
    `)
    win.document.close()
  }

  async function printLoanAgreement(loan) {
    const { data: settings } = await supabase.from('settings').select('*').single()
    const { data: appData } = await supabase
      .from('applications')
      .select('custom_interest_rate, custom_duration_days, loan_structure, multi_term_months, penalty_method, penalty_rate, penalty_fixed_fee, penalty_grace_days, penalty_cap_per_instalment')
      .eq('id', loan.application_id)
      .maybeSingle()
    const { data: termSchedule } = loan.loan_type === 'multi_term'
      ? await supabase.from('loan_term_instalments').select('*').eq('loan_id', loan.id).order('instalment_number')
      : { data: [] }

    const displayRate = loan.interest_rate
    const displayDuration = appData?.custom_duration_days || settings.loan_duration_days
    const penaltyMethod = appData?.penalty_method || 'none'
    const penaltyRate = Number(appData?.penalty_rate || 0)
    const penaltyFee = Number(appData?.penalty_fixed_fee || 0)
    const graceDays = Number(appData?.penalty_grace_days || 0)
    const penaltyCap = appData?.penalty_cap_per_instalment
    const money = value => `₦${Number(value || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`
    const penaltyText = {
      daily_percentage: `${penaltyRate}% per day on the unpaid amount of each overdue instalment`,
      fixed_daily_fee: `${money(penaltyFee)} per day for each overdue instalment`,
      one_time_percentage: `${penaltyRate}% of the unpaid instalment, charged once`,
      one_time_fixed_fee: `${money(penaltyFee)} once for each overdue instalment`,
      end_of_instalment_percentage: `${penaltyRate}% of the unpaid amount when the next instalment is assessed`,
    }
    const isMultiTerm = loan.loan_type === 'multi_term' || appData?.loan_structure === 'multi_term'
    const termMonths = Number(loan.term_months || appData?.multi_term_months || 0)
    const monthlyRate = Number(loan.monthly_interest_rate ?? displayRate)
    const monthlyInterest = Number(loan.principal) * monthlyRate / 100
    const monthlyInstalment = termMonths ? Number(loan.total_owed) / termMonths : 0


    const win = window.open('', '_blank')
    win.document.write(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Loan Agreement - ${loan.applicants?.full_name}</title>
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          * { margin:0; padding:0; box-sizing:border-box; -webkit-print-color-adjust:exact !important; print-color-adjust:exact !important; }
          body { font-family:Arial,sans-serif; color:#111; background:white; padding:16px; max-width:680px; margin:0 auto; font-size:12px; line-height:1.4; }
          .header { display:flex; justify-content:space-between; align-items:center; border-bottom:3px solid #1e3a5f; padding-bottom:10px; margin-bottom:12px; }
          .logo-block { display:flex; align-items:center; gap:8px; }
          .logo-circle { width:36px; height:36px; border-radius:8px; background:#1e3a5f; display:flex; align-items:center; justify-content:center; color:#c9a84c; font-size:18px; font-weight:900; }
          .business-name { font-size:15px; font-weight:900; color:#1e3a5f; }
          .business-sub { font-size:10px; color:#333; }
          .doc-title { font-size:12px; font-weight:800; color:#1e3a5f; text-transform:uppercase; letter-spacing:1px; text-align:right; }
          .doc-date { font-size:10px; color:#333; text-align:right; margin-top:2px; }
          .loan-summary { background:#1e3a5f; border-radius:8px; padding:12px; margin-bottom:12px; }
          .loan-summary-title { font-size:10px; color:#a8c0d6; text-transform:uppercase; letter-spacing:1px; margin-bottom:6px; font-weight:700; }
          .loan-amount { font-size:26px; font-weight:900; color:#c9a84c; margin-bottom:8px; }
          .loan-grid { display:grid; grid-template-columns:repeat(4,1fr); gap:6px; }
          .loan-item { background:rgba(255,255,255,0.12); border:1px solid rgba(255,255,255,0.2); border-radius:5px; padding:6px 8px; }
          .loan-item-label { font-size:9px; color:#a8c0d6; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:2px; }
          .loan-item-value { font-size:12px; font-weight:800; color:#fff; }
          .two-col { display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:12px; }
          .section { margin-bottom:10px; }
          .section-title { font-size:10px; font-weight:800; color:#1e3a5f; text-transform:uppercase; letter-spacing:1px; margin-bottom:6px; padding-bottom:3px; border-bottom:2px solid #1e3a5f; }
          .field { background:#f1f5f9; border-radius:5px; padding:6px 10px; margin-bottom:5px; }
          .field-label { font-size:9px; color:#444; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:2px; font-weight:700; }
          .field-value { font-size:12px; font-weight:700; color:#111; }
          .repay-box { background:#f0fdf4; border:2px solid #16a34a; border-radius:6px; padding:10px; }
          .repay-title { font-size:10px; font-weight:800; color:#14532d; margin-bottom:5px; text-transform:uppercase; }
          .repay-text { font-size:12px; color:#14532d; font-weight:600; line-height:1.6; }
          .bottom-row { display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:8px; }
          .terms-box { background:#fff7ed; border:2px solid #ea580c; border-radius:6px; padding:10px; }
          .terms-title { font-size:10px; font-weight:800; color:#9a3412; margin-bottom:5px; text-transform:uppercase; }
          .terms-text { font-size:11px; color:#7c2d12; line-height:1.5; font-weight:600; }
          .consent-box { background:#eff6ff; border:2px solid #1e3a5f; border-radius:6px; padding:10px; }
          .consent-title { font-size:10px; font-weight:800; color:#1e3a5f; margin-bottom:5px; text-transform:uppercase; }
          .consent-text { font-size:11px; color:#1e3a5f; line-height:1.5; font-weight:500; }
          .consent-stamp { background:#1e3a5f; color:#c9a84c; border-radius:5px; padding:7px 10px; font-size:10px; font-weight:800; margin-top:8px; text-align:center; }
          .footer { margin-top:10px; padding-top:8px; border-top:2px solid #e2e8f0; text-align:center; font-size:10px; color:#333; line-height:1.5; font-weight:500; }
          @media print { body { padding:8px; } @page { margin:6mm; size:A4 portrait; } }
        </style>
      </head>
      <body>
        <div class="header">
          <div class="logo-block">
            <div class="logo-circle">R</div>
            <div>
              <div class="business-name">${settings.business_name}</div>
              <div class="business-sub">Loan Management</div>
            </div>
          </div>
          <div>
            <div class="doc-title">Loan Agreement</div>
            <div class="doc-date">Date: ${new Date(loan.disbursed_at).toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' })}</div>
            <div class="doc-date">Due: ${new Date(loan.due_date).toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' })}</div>
          </div>
        </div>

        <div class="loan-summary">
          <div class="loan-summary-title">Loan Summary</div>
          <div class="loan-amount">₦${Number(loan.principal).toLocaleString()}</div><div class="loan-summary-title">${Number(loan.rollover_count || 0) > 0 ? "Current rollover capital" : "Original cash principal"}</div>
          <div class="loan-summary-title" style="color:white;margin-bottom:8px;">${isMultiTerm ? `MULTI-TERM LOAN · ${termMonths} MONTHS` : "SINGLE-TERM LOAN"}</div>
        <div class="loan-grid">
            <div class="loan-item"><div class="loan-item-label">Total Repayment</div><div class="loan-item-value">₦${Number(loan.total_owed).toLocaleString()}</div></div>
            <div class="loan-item"><div class="loan-item-label">Interest Rate</div><div class="loan-item-value">${displayRate}%</div></div>
            <div class="loan-item"><div class="loan-item-label">Duration</div><div class="loan-item-value">${isMultiTerm ? `${termMonths} months` : `${displayDuration} days`}</div></div>
            <div class="loan-item"><div class="loan-item-label">Interest Amount</div><div class="loan-item-value">₦${Number(loan.interest_amount).toLocaleString()}</div></div>
          </div>
        </div>

        ${isMultiTerm ? `<div style="margin-top:10px;color:white;font-size:11px;line-height:1.6;">Monthly flat interest: ${monthlyRate}% · Monthly interest: ₦${monthlyInterest.toLocaleString("en-NG", { maximumFractionDigits: 2 })} · Monthly instalment: ₦${monthlyInstalment.toLocaleString("en-NG", { maximumFractionDigits: 2 })}</div>` : ""}
        <div class="two-col">
          <div class="section">
            <div class="section-title">Borrower Details</div>
            <div class="field"><div class="field-label">Full Name</div><div class="field-value">${loan.applicants?.full_name}</div></div>
            <div class="field"><div class="field-label">Phone</div><div class="field-value">${loan.applicants?.phone}</div></div>
            <div class="field"><div class="field-label">BVN</div><div class="field-value">${loan.applicants?.bvn || 'N/A'}</div></div>
            <div class="field"><div class="field-label">NIN</div><div class="field-value">${loan.applicants?.nin || 'N/A'}</div></div>
            <div class="field">
              <div class="field-label">Disbursement Account</div>
              <div class="field-value">${loan.applicants?.account_name}</div>
              <div class="field-value" style="color:#444;font-size:11px;">${loan.applicants?.account_number} · ${loan.applicants?.bank_name}</div>
            </div>
          </div>
          <div>
            <div class="section">
              <div class="section-title">Guarantor Details</div>
              <div class="field"><div class="field-label">Full Name</div><div class="field-value">${loan.guarantors?.full_name}</div></div>
              <div class="field"><div class="field-label">Phone</div><div class="field-value">${loan.guarantors?.phone}</div></div>
            </div>
            <div class="repay-box">
              <div class="repay-title">Repay To</div>
              <div class="repay-text">${settings.repayment_account_name}<br>Bank: ${settings.repayment_bank}<br>Acc No: <strong>${settings.repayment_account_no}</strong></div>
            </div>
          </div>
        </div>

        <div class="bottom-row">
          <div class="terms-box">
            <div class="terms-title">${isMultiTerm ? 'Multi-Term Repayment Terms' : 'Repayment Terms'}</div>
            <div class="terms-text">
              ${isMultiTerm
                ? `Repay in ${termMonths} monthly instalments. Each monthly instalment is approximately ${money(monthlyInstalment)}. Earlier unpaid instalments must be cleared before the next is treated as settled.`
                : `Repay the agreed total by ${new Date(loan.due_date).toLocaleDateString('en-NG')}.`}
              ${isMultiTerm && penaltyMethod !== 'none'
                ? ` Late-payment penalty: ${penaltyText[penaltyMethod] || 'as agreed'}, after ${graceDays} grace day(s).${penaltyCap !== null && penaltyCap !== undefined && penaltyCap !== '' ? ` Maximum ${money(penaltyCap)} per instalment.` : ''}`
                : ''}
              ${isMultiTerm ? ' At rollover, unpaid principal, unpaid interest and accrued penalties form the proposed new principal. Rollover requires a separate proposal and borrower consent.' : ' Any rollover requires a separate agreement.'}
            </div>
          </div>
          <div class="consent-box">
            <div class="consent-title">✓ Digital Consent</div>
            <div class="consent-text">
              Accepted digitally by <strong>${loan.applicants?.full_name}</strong> on
              <strong>${new Date(loan.disbursed_at).toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' })}</strong>.
              By submitting the application, the borrower and guarantor agreed to all terms on the ${settings.business_name} platform.
            </div>
            <div class="consent-stamp">✓ DIGITALLY ACCEPTED · ${new Date(loan.disbursed_at).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}</div>
          </div>
        </div>

        <div class="footer">
          ${settings.business_name} · ${settings.repayment_bank} · ${settings.repayment_account_no}<br>
          This is a legally binding digital loan agreement.
        </div>
        <script>window.onload = function() { window.print() }</script>
      </body>
      </html>
    `)
    win.document.close()
  }

  async function printLedger(loan) {
    const { data: logs } = await supabase
      .from('loan_logs').select('*').eq('loan_id', loan.id).order('created_at', { ascending: true })
    const { data: settings } = await supabase.from('settings').select('*').single()

    const activityColors = {
      disbursement: '#1e3a5f', payment: '#16a34a',
      settled: '#16a34a', overdue: '#dc2626', rollover: '#ea580c',
    }
    const activityLabels = {
      disbursement: '🏦 Loan Disbursed', payment: '💳 Payment Received',
      settled: '✅ Loan Settled', overdue: '⚠️ Loan Overdue', rollover: '🔄 Loan Rolled Over',
    }

    const win = window.open('', '_blank')
    win.document.write(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Loan Ledger - ${loan.applicants?.full_name}</title>
        <style>
          * { margin:0; padding:0; box-sizing:border-box; -webkit-print-color-adjust:exact !important; print-color-adjust:exact !important; }
          body { font-family:Arial,sans-serif; color:#111; background:white; padding:20px; max-width:600px; margin:0 auto; font-size:13px; }
          .header { display:flex; justify-content:space-between; align-items:flex-start; border-bottom:3px solid #1e3a5f; padding-bottom:14px; margin-bottom:20px; }
          .logo-block { display:flex; align-items:center; gap:10px; }
          .logo-circle { width:40px; height:40px; border-radius:10px; background:#1e3a5f; display:flex; align-items:center; justify-content:center; color:#c9a84c; font-size:20px; font-weight:900; }
          .business-name { font-size:16px; font-weight:900; color:#1e3a5f; }
          .doc-title { font-size:13px; font-weight:700; color:#1e3a5f; text-align:right; text-transform:uppercase; letter-spacing:1px; }
          .doc-date { font-size:11px; color:#444; margin-top:4px; text-align:right; }
          .loanee-section { background:#1e3a5f; border-radius:10px; padding:14px; margin-bottom:20px; color:white; }
          .loanee-name { font-size:17px; font-weight:900; }
          .loanee-details { font-size:12px; color:#a8c0d6; margin-top:4px; }
          .summary { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin-bottom:20px; }
          .summary-card { background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:10px; }
          .summary-label { font-size:10px; color:#555; text-transform:uppercase; letter-spacing:0.5px; }
          .summary-value { font-size:15px; font-weight:800; color:#111; margin-top:3px; }
          .ledger-title { font-size:12px; font-weight:700; color:#1e3a5f; text-transform:uppercase; letter-spacing:1px; margin-bottom:12px; padding-bottom:6px; border-bottom:2px solid #e2e8f0; }
          .log-entry { display:flex; gap:14px; margin-bottom:14px; }
          .log-dot { width:11px; height:11px; border-radius:50%; margin-top:4px; flex-shrink:0; }
          .log-content { flex:1; padding-bottom:14px; border-bottom:1px dashed #e2e8f0; }
          .log-header { display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:3px; }
          .log-activity { font-size:12px; font-weight:700; }
          .log-date { font-size:11px; color:#555; }
          .log-description { font-size:11px; color:#333; line-height:1.6; }
          .log-balance { font-size:12px; font-weight:700; margin-top:3px; }
          .footer { margin-top:20px; padding-top:14px; border-top:1px solid #e2e8f0; text-align:center; font-size:11px; color:#444; }
          @media print { body { padding:12px; } @page { margin:8mm; size:A4; } }
        </style>
      </head>
      <body>
        <div class="header">
          <div class="logo-block">
            <div class="logo-circle">R</div>
            <div>
              <div class="business-name">${settings.business_name}</div>
              <div style="font-size:11px;color:#444;">Loan Management</div>
            </div>
          </div>
          <div>
            <div class="doc-title">Loan Ledger</div>
            <div class="doc-date">Generated: ${new Date().toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' })}</div>
          </div>
        </div>

        <div class="loanee-section">
          <div class="loanee-name">${loan.applicants?.full_name}</div>
          <div style="font-size:11px;font-weight:800;margin-top:4px;">${loan.loan_type === "multi_term" ? `MULTI-TERM LOAN · ${loan.term_months || loan.term_instalments?.length || "—"} MONTHS · ${loan.monthly_interest_rate ?? loan.interest_rate}% MONTHLY` : "SINGLE-TERM LOAN"}</div>
          <div class="loanee-details">Phone: ${loan.applicants?.phone} &nbsp;|&nbsp; Guarantor: ${loan.guarantors?.full_name} (${loan.guarantors?.phone})</div>
        </div>

        <div class="summary">
          <div class="summary-card"><div class="summary-label">${Number(loan.rollover_count || 0) > 0 ? "Current rollover capital" : "Original principal"}</div><div class="summary-value">₦${Number(loan.principal).toLocaleString()}</div></div>
          <div class="summary-card"><div class="summary-label">Total Owed</div><div class="summary-value">₦${Number(loan.total_owed).toLocaleString()}</div></div>
          <div class="summary-card"><div class="summary-label">Current-cycle repayments</div><div class="summary-value" style="color:#16a34a;">₦${Number(loan.amount_paid).toLocaleString()}</div></div>
          <div class="summary-card"><div class="summary-label">Outstanding</div><div class="summary-value" style="color:${Number(loan.outstanding_balance) <= 0 ? '#16a34a' : '#dc2626'};">₦${Number(loan.outstanding_balance).toLocaleString()}</div></div>
        </div>

        <div class="ledger-title">Transaction History</div>

        ${logs && logs.length > 0 ? logs.map((log, index) => `
          <div class="log-entry">
            <div class="log-dot" style="background:${activityColors[log.activity_type] || '#94a3b8'};"></div>
            <div class="log-content" style="${index === logs.length - 1 ? 'border-bottom:none;' : ''}">
              <div class="log-header">
                <div class="log-activity" style="color:${activityColors[log.activity_type] || '#94a3b8'};">${activityLabels[log.activity_type] || log.activity_type}</div>
                <div class="log-date">${new Date(log.created_at).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}</div>
              </div>
              <div class="log-description">${log.description}</div>
              <div class="log-balance" style="color:${activityColors[log.activity_type] || '#94a3b8'};">Balance after: ₦${Number(log.balance_after).toLocaleString()}</div>
            </div>
          </div>
        `).join('') : '<p style="color:#555;font-size:12px;">No activity logged yet.</p>'}

        <div class="footer">
          ${settings.business_name} · ${settings.repayment_bank} · ${settings.repayment_account_no}<br>
          Status: ${loan.status.replace('_', ' ').toUpperCase()} ${loan.rollover_count > 0 ? `· Rolled Over ${loan.rollover_count}x` : ''}
        </div>
        <script>window.onload = function() { window.print() }</script>
      </body>
      </html>
    `)
    win.document.close()
  }

  function getStatusStyle(status) {
    const styles = {
      active: { background: '#dcfce7', color: '#16a34a' },
      overdue: { background: '#fee2e2', color: '#dc2626' },
      settled: { background: '#f1f5f9', color: '#64748b' },
      rolled_over: { background: '#ffedd5', color: '#ea580c' },
    }
    return styles[status] || { background: '#f1f5f9', color: '#64748b' }
  }

  const [appSettings, setAppSettings] = useState(null)
  useEffect(() => {
    supabase.from('settings').select('*').single().then(({ data }) => {
      if (data) setAppSettings(data)
    })
  }, [])

  const filteredLoans = loans.filter(l => {
    const matchesSearch = l.applicants?.full_name?.toLowerCase().includes(search.toLowerCase())
    const matchesFilter = filter === 'all' || l.status === filter
    return matchesSearch && matchesFilter
  })

  return (
    <MainLayout>
      <div className="max-w-6xl mx-auto">

        <div className="mb-8">
          <h1 className="text-2xl font-black text-gray-800">Loans</h1>
          <p className="text-gray-400 text-sm mt-1">Manage active and past loans</p>
        </div>

        <div className="rounded-2xl p-4 mb-6 border border-slate-200 bg-slate-50">
          <p className="text-sm font-semibold text-slate-800">Loan structure is selected during the application</p>
          <p className="text-xs text-slate-600 mt-1">Review the applicant's requested Single-Term or Multi-Term duration under Applications. Disbursement uses those saved terms.</p>
        </div>

        {(() => {
          const today = new Date()
          today.setHours(0,0,0,0)
          const horizon = new Date(today)
          horizon.setDate(horizon.getDate() + 30)
          const multiLoans = loans.filter(loan =>
            loan.loan_type === 'multi_term' &&
            ['active','overdue'].includes(loan.status) &&
            loan.due_date
          )
          const getMaturityDate = loan => {
            const date = new Date(loan.due_date)
            date.setHours(0,0,0,0)
            return date
          }
          const trackedLoans = multiLoans.filter(loan => getMaturityDate(loan) <= horizon)
          const requestByLoan = new Map()
          rolloverDashboardRequests.forEach(request => {
            if (!requestByLoan.has(request.loan_id)) requestByLoan.set(request.loan_id, request)
          })
          const sections = [
            { key: 'awaiting', title: 'Awaiting borrower consent', description: 'Proposals sent to borrowers and waiting for their response.', loans: trackedLoans.filter(loan => requestByLoan.get(loan.id)?.status === 'awaiting_borrower_consent') },
            { key: 'accepted', title: 'Accepted · Awaiting your approval', description: 'Borrowers have accepted. Review the reconciliation before final approval.', loans: trackedLoans.filter(loan => requestByLoan.get(loan.id)?.status === 'borrower_accepted') },
            { key: 'matured', title: 'Matured · Rollover review due', description: 'These loans have reached maturity and can be reviewed for a new proposal.', loans: trackedLoans.filter(loan => getMaturityDate(loan) <= today && !['awaiting_borrower_consent','borrower_accepted'].includes(requestByLoan.get(loan.id)?.status)) },
            { key: 'upcoming', title: 'Approaching maturity · Next 30 days', description: 'Prepare to review these loans before their final due date.', loans: trackedLoans.filter(loan => getMaturityDate(loan) > today && !['awaiting_borrower_consent','borrower_accepted'].includes(requestByLoan.get(loan.id)?.status)) },
          ]
          const money = value => '₦' + Number(value || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 })
          const openLoan = loan => {
            setSelectedLoan(loan)
            setMessage('')
            fetchRollovers(loan.id)
          }
          return <section className="mb-6 rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden">
            <div className="p-4 sm:p-5 border-b border-slate-100 flex items-center justify-between gap-3">
              <div><h2 className="text-sm font-bold text-slate-800">Multi-Term Rollover Tracker</h2><p className="text-xs text-slate-500 mt-1">Track upcoming maturity, borrower consent and final approval. No rollover is automatic.</p></div>
              <span className="rounded-full bg-slate-100 text-slate-700 px-2.5 py-1 text-xs font-bold">{trackedLoans.length}</span>
            </div>
            {trackedLoans.length === 0 ? <p className="p-4 text-xs text-slate-500">No active multi-term loans are due within the next 30 days or currently matured.</p> :
              <div className="divide-y divide-slate-100">
                {sections.map(section => section.loans.length > 0 && <div key={section.key} className="p-4 space-y-3">
                  <div><h3 className="text-xs font-bold text-slate-700">{section.title} <span className="text-slate-400">({section.loans.length})</span></h3><p className="text-[11px] text-slate-500 mt-0.5">{section.description}</p></div>
                  {section.loans.map(loan => {
                    const request = requestByLoan.get(loan.id)
                    const due = getMaturityDate(loan)
                    const days = Math.ceil((due - today) / 86400000)
                    return <button key={loan.id} type="button" onClick={() => openLoan(loan)} className="w-full text-left rounded-lg border border-slate-200 p-3 hover:bg-slate-50 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                      <span className="min-w-0"><strong className="block text-sm text-slate-800">{loan.applicants?.full_name || 'Borrower'}</strong><span className="block text-xs text-slate-500">{money(loan.principal)} · {loan.term_months || loan.term_instalments?.length || '—'} months · {loan.monthly_interest_rate ?? loan.interest_rate}% monthly</span></span>
                      <span className="text-xs text-slate-600 sm:text-right">{days < 0 ? `Matured ${Math.abs(days)} days ago` : days === 0 ? 'Matures today' : `Matures in ${days} days`}<span className="block text-[11px] text-slate-400">{request ? request.status.replaceAll('_',' ') : 'No rollover proposal yet'}</span></span>
                    </button>
                  })}
                </div>)}
              </div>}
            {rolloverDashboardRequests.some(request => ['awaiting_borrower_consent','borrower_accepted'].includes(request.status)) && <div className="px-4 pb-4 text-[11px] text-slate-500">Consent links and final approval controls are available inside each loan's details. Expired or declined proposals remain in the loan's history.</div>}
          </section>
        })()}

        {approvedApps.length > 0 && (
          <section className="bg-white rounded-xl border border-emerald-200 shadow-sm overflow-hidden mb-6">
            <div className="p-4 sm:p-5 border-b border-emerald-100 bg-emerald-50/60">
              <div className="flex items-center justify-between gap-3">
                <div><h2 className="text-sm font-bold text-slate-800">Approved · Awaiting Disbursement</h2><p className="text-xs text-slate-600 mt-1">Review the approved loan and disburse only when funds are ready to be released.</p></div>
                <span className="rounded-full bg-emerald-100 text-emerald-800 px-2.5 py-1 text-xs font-bold">{approvedApps.length}</span>
              </div>
            </div>
            <div className="divide-y divide-slate-100">
              {approvedApps.map(app => {
                const principal = Number(app.loan_amount_requested || 0)
                const rate = Number(app.custom_interest_rate ?? appSettings?.standard_interest_rate ?? 18)
                const months = Number(app.multi_term_months || 1)
                const multi = app.loan_structure === 'multi_term'
                const monthlyPrincipal = multi ? principal / months : principal
                const monthlyInterest = principal * rate / 100
                const totalInterest = multi ? monthlyInterest * months : monthlyInterest
                const totalRepayment = principal + totalInterest
                const money = value => `₦${Number(value || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`
                return <div key={app.id} className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="min-w-0 space-y-1">
                    <p className="font-bold text-slate-800">{app.applicants?.full_name || 'Applicant'}</p>
                    <p className="text-xs text-slate-500">{app.applicants?.phone || 'No phone'} · {multi ? `Multi-term · ${months} months` : `Single-term · ${app.custom_duration_days || appSettings?.loan_duration_days || 30} days`}</p>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600 pt-1"><span>Principal: <strong>{money(principal)}</strong></span><span>Interest: <strong>{rate}% {multi ? 'monthly' : 'for the term'}</strong></span>{multi && <span>Monthly instalment: <strong>{money(monthlyPrincipal + monthlyInterest)}</strong></span>}<span>Total repayment: <strong>{money(totalRepayment)}</strong></span></div>
                    <p className="text-[11px] text-slate-400">Approved {new Date(app.reviewed_at || app.created_at).toLocaleDateString('en-NG', { day:'numeric', month:'short', year:'numeric' })} · Awaiting disbursement</p>
                  </div>
                  <button type="button" disabled={disbursing === app.id} onClick={() => {
                    const summary = multi
                      ? `Disburse ${money(principal)} to ${app.applicants?.full_name}?\n\n${months} monthly instalments\nMonthly interest: ${rate}%\nMonthly instalment: ${money(monthlyPrincipal + monthlyInterest)}\nTotal repayment: ${money(totalRepayment)}\n\nConfirm only if you are releasing the funds now.`
                      : `Disburse ${money(principal)} to ${app.applicants?.full_name}?\n\nInterest: ${rate}%\nTotal repayment: ${money(totalRepayment)}\n\nConfirm only if you are releasing the funds now.`
                    if (window.confirm(summary)) createLoanFromApplication(app)
                  }} className="shrink-0 rounded-lg bg-slate-900 text-white px-4 py-2.5 text-xs font-bold hover:bg-slate-700 disabled:opacity-50">{disbursing === app.id ? 'Disbursing…' : 'Disburse Loan'}</button>
                </div>
              })}
            </div>
          </section>
        )}
        {message && !selectedLoan && <div className="mb-4 rounded-lg border border-slate-200 bg-slate-50 text-slate-700 px-4 py-3 text-sm">{message}</div>}
        <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] gap-5 lg:gap-6">

          <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
            <div className="p-4 border-b space-y-3">
              <div className="flex items-center gap-3">
                <div className="w-1 h-5 rounded-full" style={{ background: '#c9a84c' }}></div>
                <h2 className="text-sm font-bold text-gray-700">All Loans</h2>
              </div>
              <input
                type="text"
                placeholder="Search by name..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full border border-gray-200 rounded-xl px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-500"
              />
              <div className="flex gap-2 flex-wrap">
                {['all', 'active', 'overdue', 'settled'].map(f => (
                  <button
                    key={f}
                    onClick={() => setFilter(f)}
                    className="px-3 py-1 rounded-lg text-xs font-semibold transition"
                    style={filter === f
                      ? { background: '#1e3a5f', color: 'white' }
                      : { background: '#f1f5f9', color: '#64748b' }}
                  >
                    {f.charAt(0).toUpperCase() + f.slice(1)}
                  </button>
                ))}
              </div>
            </div>

            {loading ? (
              <div className="p-10 text-center text-gray-400 text-sm">Loading...</div>
            ) : filteredLoans.length === 0 ? (
              <div className="p-10 text-center">
                <p className="text-gray-300 text-4xl mb-2">💰</p>
                <p className="text-gray-400 text-sm">No loans found</p>
              </div>
            ) : (
              <div className="divide-y">
                {filteredLoans.map(loan => (
                  <div
                    key={loan.id}
                    onClick={() => {
                      setSelectedLoan(loan)
                      fetchRollovers(loan.id)
                      setMessage('')
                    }}
                    className={`p-4 cursor-pointer hover:bg-gray-50 transition ${selectedLoan?.id === loan.id ? 'bg-slate-100' : ''}`}
                  >
                    <div className="flex justify-between items-start">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <p className="font-semibold text-gray-800 text-sm">{loan.applicants?.full_name}</p>
                          {loan.rollover_count > 0 && (
                            <span className="px-2 py-0.5 rounded-lg text-xs font-bold" style={{ background: '#ffedd5', color: '#ea580c' }}>
                              🔄 Rollover x{loan.rollover_count}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-gray-400">
                          ₦{Number(loan.total_owed).toLocaleString()} total · Due:{' '}
                          {new Date(loan.due_date).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}
                        </p>
                      </div>
                      <div className="text-right space-y-1">
                        <span className="px-2 py-1 rounded-lg text-xs font-semibold" style={getStatusStyle(loan.status)}>
                          {loan.status.replace('_', ' ').toUpperCase()}
                        </span>
                        <p className="text-xs text-gray-400">₦{Number(loan.outstanding_balance).toLocaleString()} left</p>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {selectedLoan && (
            <div className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-[2px] flex items-center justify-center p-2 sm:p-5" onClick={() => setSelectedLoan(null)}>
              <section role="dialog" aria-modal="true" aria-label="Loan details" onClick={e => e.stopPropagation()} className="bg-white w-full max-w-3xl rounded-xl shadow-2xl overflow-y-auto overscroll-contain p-4 sm:p-7 space-y-5" style={{ maxHeight: 'calc(100dvh - 16px)', paddingBottom: 'max(1rem, env(safe-area-inset-bottom))', WebkitOverflowScrolling: 'touch' }}>
                <div className="sticky top-0 z-10 -mx-4 -mt-4 sm:-mx-7 sm:-mt-7 px-4 sm:px-7 py-2 mb-1 bg-white/95 backdrop-blur border-b border-slate-200 flex justify-end">
                  <button type="button" onClick={() => setSelectedLoan(null)} className="w-9 h-9 rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50" aria-label="Close loan details">×</button>
                </div>

              <div className="flex justify-between items-start">
                <div>
                  <h2 className="font-black text-gray-800 text-lg">{selectedLoan.applicants?.full_name}</h2>
                  <p className="text-xs font-bold mt-1 text-slate-600">{selectedLoan.loan_type === "multi_term" ? `MULTI-TERM LOAN · ${selectedLoan.term_months || selectedLoan.term_instalments?.length || "—"} MONTHS` : "SINGLE-TERM LOAN"}</p>
                  <div className="flex items-center gap-2 mt-1">
                    <span className="px-2 py-1 rounded-lg text-xs font-semibold" style={getStatusStyle(selectedLoan.status)}>
                      {selectedLoan.status.replace('_', ' ').toUpperCase()}
                    </span>
                    {selectedLoan.rollover_count > 0 && (
                      <span className="px-2 py-0.5 rounded-lg text-xs font-bold" style={{ background: '#ffedd5', color: '#ea580c' }}>
                        🔄 Rollover x{selectedLoan.rollover_count}
                      </span>
                    )}
                  </div>
                </div>
                <button
                  onClick={() => printLoanAgreement(selectedLoan)}
                  className="text-xs px-3 py-2 rounded-xl font-semibold transition"
                  style={{ background: '#f1f5f9', color: '#1e3a5f' }}
                >
                  Print Agreement
                </button>
              </div>

              {(() => {
                const originalDisbursement = (selectedLoan.loan_logs || [])
                  .filter(log => log.activity_type === 'disbursement')
                  .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))[0]
                const originalCapital = Number(originalDisbursement?.amount || (Number(selectedLoan.rollover_count || 0) === 0 ? selectedLoan.principal : 0))
                const lifetimeRepayments = (selectedLoan.instalments || []).reduce((sum, row) => sum + Number(row.amount_paid || 0), 0)
                const lifetimeInterest = Math.max(0, lifetimeRepayments - originalCapital)
                return <div className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="rounded-xl p-3" style={{ background: '#f8fafc' }}>
                      <p className="text-xs text-gray-400">Original cash disbursed</p>
                      <p className="font-bold text-gray-800">₦{originalCapital.toLocaleString()}</p>
                    </div>
                    <div className="rounded-xl p-3" style={{ background: '#fff7ed' }}>
                      <p className="text-xs text-orange-600">Current rollover capital</p>
                      <p className="font-bold text-gray-800">₦{Number(selectedLoan.principal).toLocaleString()}</p>
                    </div>
                    <div className="rounded-xl p-3" style={{ background: '#f8fafc' }}>
                      <p className="text-xs text-gray-400">Current-cycle interest ({selectedLoan.interest_rate}%)</p>
                      <p className="font-bold text-gray-800">₦{Number(selectedLoan.interest_amount).toLocaleString()}</p>
                    </div>
                    <div className="rounded-xl p-3" style={{ background: '#f8fafc' }}>
                      <p className="text-xs text-gray-400">Current-cycle total owed</p>
                      <p className="font-bold text-gray-800">₦{Number(selectedLoan.total_owed).toLocaleString()}</p>
                    </div>
                    <div className="rounded-xl p-3" style={{ background: '#f8fafc' }}>
                      <p className="text-xs text-gray-400">Current-cycle repayments</p>
                      <p className="font-bold text-green-600">₦{Number(selectedLoan.amount_paid).toLocaleString()}</p>
                    </div>
                    <div className="rounded-xl p-3" style={{ background: '#f8fafc' }}>
                      <p className="text-xs text-gray-400">Lifetime repayments</p>
                      <p className="font-bold text-green-700">₦{lifetimeRepayments.toLocaleString()}</p>
                    </div>
                    <div className="rounded-xl p-3" style={{ background: '#f0fdf4' }}>
                      <p className="text-xs text-green-700">Lifetime interest collected*</p>
                      <p className="font-bold text-green-700">₦{lifetimeInterest.toLocaleString()}</p>
                    </div>
                    <div className="rounded-xl p-3" style={{ background: '#fff1f2' }}>
                      <p className="text-xs text-red-400">Current outstanding balance</p>
                      <p className="font-black text-red-600 text-xl">₦{Number(selectedLoan.outstanding_balance).toLocaleString()}</p>
                    </div>
                  </div>
                  {Number(selectedLoan.rollover_count || 0) > 0 && <p className="text-xs text-gray-500">The original cash disbursement is shown separately from the capital carried into the latest rollover. *Lifetime interest is a cash-basis estimate: lifetime repayments less original principal, floored at zero. Finance remains the authoritative reconciled report where historical allocations are incomplete.</p>}
                </div>
              })()}

              <div className="space-y-1">
                <p className="text-xs text-gray-400">Disbursed: {new Date(selectedLoan.disbursed_at).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}</p>
                <p className="text-xs text-gray-400">Due: {new Date(selectedLoan.due_date).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}</p>
                <p className="text-xs text-gray-400">Guarantor: {selectedLoan.guarantors?.full_name} · {selectedLoan.guarantors?.phone}</p>
              </div>

              <LoanLedger
                loanId={selectedLoan.id}
                loan={selectedLoan}
                onPrint={() => printLedger(selectedLoan)}
              />

              {rollovers.length > 0 && (
                <div>
                  <h3 className="text-sm font-bold text-gray-700 mb-3 flex items-center gap-2">
                    <span>🔄</span> Rollover History
                  </h3>
                  <div className="space-y-2">
                    {rollovers.map(r => (
                      <div key={r.id} className="rounded-xl p-3 border border-orange-100" style={{ background: '#fffbf5' }}>
                        <div className="flex justify-between items-start">
                          <div>
                            <p className="text-xs font-bold text-orange-600">Rollover #{r.rollover_number}</p>
                            <p className="text-xs text-gray-500 mt-0.5">Previous outstanding: ₦{Number(r.previous_outstanding).toLocaleString()}</p>
                            <p className="text-xs text-gray-500">New total: ₦{Number(r.new_total_owed).toLocaleString()} at {r.new_interest_rate}%</p>
                          </div>
                          <p className="text-xs text-gray-400">
                            {new Date(r.rolled_over_at).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {selectedLoan.loan_type === 'multi_term' && (
                <div className="rounded-xl border border-orange-100 bg-orange-50/60 p-3">
                  <p className="text-xs font-semibold text-orange-800">Total accrued instalment penalties</p>
                  <p className="text-lg font-black text-orange-900">₦{Number(selectedLoan.penalty_total || 0).toLocaleString()}</p>
                  <p className="text-[11px] text-orange-700 mt-1">Tracked separately from scheduled principal and interest. Penalties are included in the maturity reconciliation, not silently added to regular repayment balance.</p>
                </div>
              )}
              {selectedLoan.loan_type === 'multi_term' && selectedLoan.term_instalments?.length > 0 && (
                <div className="border-t pt-4">
                  <h3 className="text-sm font-bold text-gray-700 mb-3">Monthly Repayment Schedule</h3>
                  <div className="space-y-2">{selectedLoan.term_instalments.map(term => (
                    <div key={term.id} className="rounded-xl border p-3 flex justify-between gap-3 items-center">
                      <div><p className="text-xs font-bold text-slate-700">Month {term.instalment_number} · Due {new Date(`${term.due_date}T00:00:00`).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}</p><p className="text-xs text-slate-500 mt-1">Principal ₦{Number(term.principal_due).toLocaleString()} · Interest ₦{Number(term.interest_due).toLocaleString()}</p><p className="text-xs text-slate-500">Paid ₦{Number(term.amount_paid).toLocaleString()} · Balance ₦{Number(term.outstanding_amount).toLocaleString()}</p><p className="text-xs text-orange-700">Penalty accrued: ₦{Number(term.penalty_total || 0).toLocaleString()}</p>{Number(term.penalty_total || 0)>0 && <button onClick={()=>waiveTermPenalty(term)} className="mt-1 text-xs font-semibold text-slate-600 underline">Waive penalty (with reason)</button>}</div>
                      <span className={`text-xs font-semibold px-2 py-1 rounded-lg ${term.status === 'paid' ? 'bg-green-100 text-green-700' : term.status === 'overdue' ? 'bg-red-100 text-red-700' : term.status === 'partially_paid' ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-600'}`}>{term.status.replace('_', ' ').toUpperCase()}</span>
                    </div>
                  ))}</div>
                </div>
              )}
              {selectedLoan.instalments?.length > 0 && (
                <div>
                  <h3 className="text-sm font-bold text-gray-700 mb-3">Payment History</h3>
                  <div className="space-y-2">
                    {selectedLoan.instalments.map(inst => (
                      <div key={inst.id} className="flex justify-between items-center rounded-xl p-3" style={{ background: '#f8fafc' }}>
                        <div>
                          <p className="text-sm font-semibold text-gray-700">₦{Number(inst.amount_paid).toLocaleString()}</p>
                          <p className="text-xs text-gray-500">
                            {getRecordedPaymentCycle(selectedLoan, inst) === null ? 'Legacy payment · cycle not verified' : getRecordedPaymentCycle(selectedLoan, inst) === 0 ? 'Original loan cycle' : `Rollover cycle #${getRecordedPaymentCycle(selectedLoan, inst)}`}
                            {Number.isFinite(Number(inst.allocated_principal)) && Number(inst.allocated_principal) + Number(inst.allocated_interest) > 0 ? ` · Principal ₦${Number(inst.allocated_principal).toLocaleString()} · Interest ₦${Number(inst.allocated_interest).toLocaleString()}` : ''}
                          </p>
                          {inst.note && <p className="text-xs text-gray-400">{inst.note}</p>}
                        </div>
                        <div className="text-right">
                          <p className="text-xs text-gray-400">
                            {new Date(inst.payment_date).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}
                          </p>
                          <button
                            onClick={() => printReceipt(selectedLoan, inst)}
                            className="text-xs font-medium mt-1"
                            style={{ color: '#1e3a5f' }}
                          >
                            Print Receipt
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {['active', 'overdue'].includes(selectedLoan.status) && (
  <div className="border-t pt-4">
    <h3 className="text-sm font-bold text-gray-700 mb-3">Record Payment</h3>
                  <div className="space-y-3">
                    <input
                      type="text"
                      placeholder="Amount e.g. 50,000"
                      value={instalment.amount}
                      onChange={(e) => {
                        const raw = e.target.value.replace(/,/g, '')
                        if (!isNaN(raw) || raw === '') {
                          setInstalment({ ...instalment, amount: raw === '' ? '' : Number(raw).toLocaleString() })
                        }
                      }}
                      className="w-full border border-gray-200 rounded-xl px-4 py-2 text-sm focus:outline-none focus:ring-2"
                    />
                    <input
                      type="date"
                      value={instalment.date}
                      onChange={(e) => setInstalment({ ...instalment, date: e.target.value })}
                      className="w-full border border-gray-200 rounded-xl px-4 py-2 text-sm focus:outline-none focus:ring-2"
                    />
                    <input
                      type="text"
                      placeholder="Note (optional)"
                      value={instalment.note}
                      onChange={(e) => setInstalment({ ...instalment, note: e.target.value })}
                      className="w-full border border-gray-200 rounded-xl px-4 py-2 text-sm focus:outline-none focus:ring-2"
                    />
                    {message && (
                      <p className={`text-sm font-medium ${message.includes('Error') ? 'text-red-500' : 'text-green-600'}`}>
                        {message}
                      </p>
                    )}
                    <button
                      onClick={addInstalment}
                      disabled={adding}
                      className="w-full text-white py-2 rounded-xl text-sm font-bold hover:opacity-90 transition disabled:opacity-50"
                      style={{ background: 'linear-gradient(135deg, #1e3a5f, #2d5282)' }}
                    >
                      {adding ? 'Recording...' : 'Record Payment'}
                    </button>
                  </div>
                </div>
              )}

              {selectedLoan.loan_type === 'multi_term' &&
                (selectedLoan.status === 'active' || selectedLoan.status === 'overdue') &&
                Number(selectedLoan.penalty_total || 0) > 0 && (
                <div className="border-t pt-4 space-y-3">
                  <div>
                    <h3 className="text-sm font-bold text-slate-800">Record penalty payment</h3>
                    <p className="text-xs text-slate-500 mt-1">This records payment against accrued penalties only. It does not reduce the scheduled principal or interest balance.</p>
                    <p className="text-sm font-bold text-orange-700 mt-1">Accrued penalties: ₦{Number(selectedLoan.penalty_total || 0).toLocaleString()}</p>
                  </div>
                  <input type="text" placeholder="Penalty amount (₦)" value={penaltyPayment.amount} onChange={e=>setPenaltyPayment({...penaltyPayment,amount:e.target.value.replace(/[^0-9.]/g,'')})} className="w-full border rounded-xl px-4 py-2 text-sm"/>
                  <input type="date" value={penaltyPayment.date} onChange={e=>setPenaltyPayment({...penaltyPayment,date:e.target.value})} className="w-full border rounded-xl px-4 py-2 text-sm"/>
                  <input type="text" placeholder="Note (optional)" value={penaltyPayment.note} onChange={e=>setPenaltyPayment({...penaltyPayment,note:e.target.value})} className="w-full border rounded-xl px-4 py-2 text-sm"/>
                  <button onClick={recordPenaltyPayment} disabled={recordingPenaltyPayment} className="w-full rounded-xl bg-teal-700 text-white py-2 text-sm font-bold disabled:opacity-50">{recordingPenaltyPayment?'Recording…':'Record penalty payment'}</button>
                </div>
              )}

              {selectedLoan.loan_type === 'multi_term' &&
                (selectedLoan.status === 'active' || selectedLoan.status === 'overdue') &&
                selectedLoan.due_date && new Date(selectedLoan.due_date).toISOString().slice(0,10) <= new Date().toISOString().slice(0,10) && (
                <div className="border-t pt-4 space-y-3">
                  <div>
                    <h3 className="text-sm font-bold text-slate-800">Maturity rollover review</h3>
                    <p className="text-xs text-slate-500 mt-1">Create a proposal from unpaid principal, earned interest and accrued penalties. No rollover or cash disbursement occurs until the borrower consents and you approve.</p>
                  </div>
                  <div className="rounded-xl border border-slate-200 p-3 space-y-2">
                    <p className="text-xs text-slate-600">Unpaid principal: <strong>₦{(selectedLoan.term_instalments || []).reduce((sum,t)=>sum+Math.max(0,Number(t.principal_due)-Number(t.principal_paid)),0).toLocaleString()}</strong></p>
                    <p className="text-xs text-slate-600">Unpaid earned interest: <strong>₦{(selectedLoan.term_instalments || []).reduce((sum,t)=>sum+Math.max(0,Number(t.interest_due)-Number(t.interest_paid)),0).toLocaleString()}</strong></p>
                    <p className="text-xs text-slate-600">Accrued penalties: <strong>₦{Number(selectedLoan.penalty_total || 0).toLocaleString()}</strong></p>
                    <p className="text-sm font-bold text-slate-900">Proposed new principal: ₦{(Math.max(0,(selectedLoan.term_instalments || []).reduce((sum,t)=>sum+Number(t.principal_due)-Number(t.principal_paid),0)) + Math.max(0,(selectedLoan.term_instalments || []).reduce((sum,t)=>sum+Number(t.interest_due)-Number(t.interest_paid),0)) + Number(selectedLoan.penalty_total || 0)).toLocaleString()}</p>
                  </div>
                  <label className="block text-xs font-semibold text-slate-600">New loan structure
                    <select value={multiRolloverForm.structure} onChange={e=>setMultiRolloverForm({...multiRolloverForm,structure:e.target.value})} className="mt-1 w-full border rounded-lg p-2.5 text-sm">
                      <option value="single_term">Single-term · 1 month</option>
                      <option value="multi_term">Multi-term · monthly instalments</option>
                    </select>
                  </label>
                  {multiRolloverForm.structure === 'multi_term' && <label className="block text-xs font-semibold text-slate-600">Duration (months)
                    <select value={multiRolloverForm.months} onChange={e=>setMultiRolloverForm({...multiRolloverForm,months:e.target.value})} className="mt-1 w-full border rounded-lg p-2.5 text-sm">
                      {Array.from({length:12},(_,i)=><option key={i+1} value={String(i+1)}>{i+1} {i===0?'month':'months'}</option>)}
                    </select>
                  </label>}
                  <label className="block text-xs font-semibold text-slate-600">New monthly / term interest rate (%)
                    <input type="number" min="0" step="0.01" value={multiRolloverForm.rate} onChange={e=>setMultiRolloverForm({...multiRolloverForm,rate:e.target.value})} className="mt-1 w-full border rounded-lg p-2.5 text-sm"/>
                  </label>
                  {(() => {
                    const base = Math.max(0,(selectedLoan.term_instalments || []).reduce((sum,t)=>sum+Number(t.principal_due)-Number(t.principal_paid)+Number(t.interest_due)-Number(t.interest_paid),0)) + Number(selectedLoan.penalty_total || 0)
                    const months = multiRolloverForm.structure === 'multi_term' ? Number(multiRolloverForm.months) : 1
                    const interest = base * Number(multiRolloverForm.rate || 0) / 100 * months
                    return <div className="rounded-lg bg-slate-50 p-3 text-xs space-y-1">
                      <p>New principal: <strong>₦{base.toLocaleString()}</strong></p>
                      <p>New interest: <strong>₦{interest.toLocaleString()}</strong></p>
                      <p>Estimated total: <strong>₦{(base+interest).toLocaleString()}</strong></p>
                    </div>
                  })()}
                  <button disabled={creatingProposal} onClick={()=>createMultiTermRolloverProposal(selectedLoan,multiRolloverForm)} className="w-full rounded-xl bg-slate-900 text-white py-3 text-sm font-bold disabled:opacity-50">{creatingProposal?'Creating proposal…':'Create borrower consent proposal'}</button>
                  {consentLink && <div className="rounded-lg border border-slate-200 p-3 space-y-2">
                    <p className="text-xs font-bold text-slate-700">Borrower consent link</p>
                    <input readOnly value={consentLink} className="w-full text-xs border rounded p-2 bg-slate-50"/>
                    <div className="flex gap-2"><button onClick={copyConsentLink} className="flex-1 border rounded-lg py-2 text-xs font-semibold">Copy link</button>
                    {selectedLoan.applicants?.phone && <a className="flex-1 text-center rounded-lg py-2 text-xs font-bold text-white bg-green-600" target="_blank" rel="noreferrer" href={`https://wa.me/${String(selectedLoan.applicants.phone).replace(/^0/,'234').replace(/\D/g,'')}?text=${encodeURIComponent('Please review and respond to your REGNUM loan rollover proposal: '+consentLink)}`}>Send on WhatsApp</a>}</div>
                  </div>}
                  {rolloverRequests.filter(r=>r.loan_id===selectedLoan.id).map(request=><div key={request.id} className="rounded-lg border p-3 text-xs flex items-center justify-between gap-2">
                    <div><strong>Proposal #{request.request_number}</strong><p className="text-slate-500 mt-1">{request.status.replaceAll('_',' ')}</p></div>
                    {request.status==='borrower_accepted' && <button disabled={rollingOver} onClick={()=>finalizeMultiTermRollover(request.id)} className="bg-slate-900 text-white rounded-lg px-3 py-2 font-bold">{rollingOver?'Processing…':'Approve rollover'}</button>}
                  </div>)}
                  {message && <p className="text-xs text-slate-700">{message}</p>}
                </div>
              )}

              {selectedLoan.loan_type !== 'multi_term' &&
                (selectedLoan.status === 'active' || selectedLoan.status === 'overdue') &&
                selectedLoan.outstanding_balance > 0 && (
                <div className="border-t pt-4 space-y-3">
                  {!showRolloverForm ? (
                    <button onClick={() => {
                      const now = new Date()
                      const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
                      setRolloverForm({ startDate: today, rate: String(appSettings?.penalty_interest_rate ?? 20), duration: String(appSettings?.loan_duration_days ?? 30) })
                      setShowRolloverForm(true)
                      setMessage('')
                    }} className="w-full text-white py-2 rounded-xl text-sm font-bold" style={{ background: 'linear-gradient(135deg, #ea580c, #c2410c)' }}>
                      🔄 Roll Over Loan
                    </button>
                  ) : (
                    <div className="rounded-xl border border-orange-200 p-4 space-y-3" style={{ background: '#fffbf5' }}>
                      <h3 className="text-sm font-bold text-gray-800">Set rollover terms</h3>
                      <label className="block text-xs font-semibold text-gray-600">Rollover start date
                        <input type="date" value={rolloverForm.startDate} onChange={e => setRolloverForm({ ...rolloverForm, startDate: e.target.value })} className="mt-1 w-full border border-slate-200 rounded-lg px-3 py-2.5 text-sm" />
                      </label>
                      <label className="block text-xs font-semibold text-gray-600">New interest rate (%)
                        <input type="number" min="0" step="0.01" value={rolloverForm.rate} onChange={e => setRolloverForm({ ...rolloverForm, rate: e.target.value })} className="mt-1 w-full border rounded-lg p-2 text-sm" />
                      </label>
                      <label className="block text-xs font-semibold text-gray-600">New duration (days)
                        <input type="number" min="1" step="1" value={rolloverForm.duration} onChange={e => setRolloverForm({ ...rolloverForm, duration: e.target.value })} className="mt-1 w-full border rounded-lg p-2 text-sm" />
                      </label>
                      {message && <p className="text-xs text-red-600">{message}</p>}
                      <div className="flex gap-2">
                        <button onClick={() => { setShowRolloverForm(false); setMessage('') }} className="flex-1 border rounded-lg py-2 text-sm font-semibold">Cancel</button>
                        <button disabled={rollingOver} onClick={() => { if (window.confirm('Confirm this rollover?')) handleRollover(selectedLoan, rolloverForm) }} className="flex-1 text-white rounded-lg py-2 text-sm font-bold disabled:opacity-50" style={{ background: '#c2410c' }}>{rollingOver?'Processing…':'Confirm rollover'}</button>
                      </div>
                    </div>
                  )}
                  {selectedLoan.guarantors?.phone && <a href={getWhatsAppRolloverLink(selectedLoan, appSettings)} target="_blank" rel="noopener noreferrer" className="w-full flex items-center justify-center gap-2 py-2 rounded-xl text-sm font-bold" style={{ background: '#25d366', color: 'white' }}>📱 Notify Guarantor on WhatsApp</a>}
                </div>
              )}

              </section>
            </div>
          )}
        </div>
      </div>
    </MainLayout>
  )
}
