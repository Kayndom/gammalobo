import { useState, useEffect } from 'react'
import { useParams } from 'react-router-dom'
import { supabase } from '../lib/supabase'

export default function LoaneeForm() {
  const { token } = useParams()
  const [loading, setLoading] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [error, setError] = useState('')
  const [settings, setSettings] = useState(null)
  const [applicationData, setApplicationData] = useState(null)
  const [isReturning, setIsReturning] = useState(false)
  const [keepGuarantor, setKeepGuarantor] = useState(null)
  const [previousGuarantor, setPreviousGuarantor] = useState(null)
  const [detected, setDetected] = useState(false)
  const [detecting, setDetecting] = useState(false)
  const [verifiedApplicantId, setVerifiedApplicantId] = useState(null)

  const [form, setForm] = useState({
    full_name: '', phone: '', email: '', address: '', occupation: '',
    bvn: '', nin: '', bank_name: '', account_number: '', account_name: '',
    guarantor_name: '', guarantor_phone: '', guarantor_email: '',
  })

  useEffect(() => {
    async function fetchData() {
      const { data, error: requestError } = await supabase.functions.invoke('public-intake', {
        body: { action: 'application.load', token },
      })
      if (requestError || data?.error) {
        setError(data?.error || 'Invalid or expired application link.')
        return
      }
      setSettings(data.settings || null)
      setApplicationData(data.application || null)
    }
    fetchData()
  }, [token])

  function handleChange(field, value) {
    setForm({ ...form, [field]: value })
  }

  async function detectReturningLoanee() {
    // Names are not unique identifiers. Only exact, non-empty identifiers
    // may be used to identify a returning applicant.
    const identifiers = [
      ['phone', form.phone.trim()],
      ['bvn', form.bvn.trim()],
      ['nin', form.nin.trim()],
      ['email', form.email.trim().toLowerCase()],
    ].filter(([, value]) => value)

    if (identifiers.length === 0) {
      setError('Please enter your phone number, BVN, NIN or email to check for an existing application. A name alone cannot verify identity.')
      return
    }

    setDetecting(true)
    setError('')
    setVerifiedApplicantId(null)

    try {
      const { data, error: requestError } = await supabase.functions.invoke('public-intake', {
        body: {
          action: 'application.detect',
          token,
          identifiers: { phone: form.phone, bvn: form.bvn, nin: form.nin, email: form.email },
        },
      })
      if (requestError || data?.error) throw new Error(data?.error || requestError?.message)
      const existing = data.applicant
      if (existing) {
        setVerifiedApplicantId(existing.id)
        setForm(prev => ({
          ...prev,
          full_name: existing.full_name || prev.full_name,
          phone: existing.phone || prev.phone,
          email: existing.email || prev.email,
          address: existing.address || prev.address,
          occupation: existing.occupation || prev.occupation,
          bvn: existing.bvn || prev.bvn,
          nin: existing.nin || prev.nin,
          bank_name: existing.bank_name || prev.bank_name,
          account_number: existing.account_number || prev.account_number,
          account_name: existing.account_name || prev.account_name,
        }))
        setPreviousGuarantor(data.previousGuarantor || null)
        setIsReturning(true)
      } else {
        setVerifiedApplicantId(null)
        setPreviousGuarantor(null)
        setIsReturning(false)
      }
      setDetected(true)
    } catch (err) {
      console.error(err)
      setError('We could not safely verify your details. Please check them and try again.')
      setDetected(false)
    } finally {
      setDetecting(false)
    }
  }

  async function handleSubmit() {
    setLoading(true)
    setError('')

    if (!form.bvn && !form.nin) {
      setError('Please provide at least your BVN or NIN.')
      setLoading(false)
      return
    }

    if (isReturning && keepGuarantor === null) {
      setError('Please choose whether to keep or change your guarantor.')
      setLoading(false)
      return
    }

    if (!isReturning || keepGuarantor === false) {
      if (!form.guarantor_name || !form.guarantor_phone) {
        setError('Please provide guarantor name and phone.')
        setLoading(false)
        return
      }
    }

    try {
      const keep = isReturning && keepGuarantor && Boolean(previousGuarantor)
      const { data, error: requestError } = await supabase.functions.invoke('public-intake', {
        body: {
          action: 'application.submit',
          token,
          form,
          keepGuarantor: keep,
          previousGuarantorId: keep ? previousGuarantor.id : null,
          guarantor: {
            full_name: form.guarantor_name,
            phone: form.guarantor_phone,
            email: form.guarantor_email,
          },
        },
      })
      if (requestError || data?.error) throw new Error(data?.error || requestError?.message)
      setSubmitted(true)
    } catch (err) {
      setError('Something went wrong. Please try again.')
      console.error(err)
    }
    setLoading(false)
  }

  const displayRate = applicationData?.custom_interest_rate ?? settings?.standard_interest_rate ?? 18
  const money = value => `₦${Number(value || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  const displayDuration = applicationData?.custom_duration_days ?? settings?.loan_duration_days ?? 30
  const penaltyRate = settings?.penalty_interest_rate ?? 20

  if (submitted) return (
    <div className="min-h-screen bg-gray-100 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-md p-8 max-w-md w-full text-center">
        <div className="text-green-500 text-5xl mb-4">✓</div>
        <h2 className="text-xl font-bold text-gray-800 mb-2">Application Submitted</h2>
        <p className="text-gray-500 text-sm">
          {isReturning && keepGuarantor
            ? 'Your previous guarantor will receive a consent request for this new loan.'
            : 'Your guarantor will receive a link to complete their section.'}
          {' '}You will be contacted once your application is reviewed.
        </p>
      </div>
    </div>
  )

  return (
    <div className="min-h-screen bg-gray-100 py-10 px-4">
      <div className="max-w-xl mx-auto">

        <div className="text-center mb-8">
          <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl mb-3"
            style={{ background: 'linear-gradient(135deg, #1e3a5f, #2d5282)' }}>
            <span className="text-2xl font-black text-white">R</span>
          </div>
          <h1 className="text-2xl font-black text-gray-800">{settings?.business_name || 'Regnum Ventures'}</h1>
          <p className="text-gray-500 text-sm mt-1">Loan Application Form</p>
        </div>

        {error && (
          <div className="bg-red-50 border border-red-200 rounded-xl p-4 mb-6 text-center">
            <p className="text-red-600 text-sm font-medium">{error}</p>
          </div>
        )}

        {isReturning && (
          <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 mb-6">
            <p className="text-blue-800 text-sm font-bold">👋 Welcome back!</p>
            <p className="text-blue-700 text-xs mt-1">We matched your details to an existing REGNUM record. For your privacy, please enter your information again and review it carefully.</p>
          </div>
        )}

        <div className="bg-white rounded-xl shadow-sm p-6 space-y-6">
          {applicationData && (() => {
            const principal = Number(applicationData.loan_amount_requested || 0)
            const rate = Number(applicationData.custom_interest_rate ?? settings?.standard_interest_rate ?? 18)
            const multi = applicationData.loan_structure === 'multi_term'
            const months = Number(applicationData.multi_term_months || 0)
            const days = Number(applicationData.custom_duration_days ?? settings?.loan_duration_days ?? 30)
            const interest = multi ? principal * rate * months / 100 : principal * rate / 100
            const total = principal + interest
            const money = value => `₦${Number(value).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`
            return (
              <section className="rounded-xl border border-slate-200 bg-slate-50 p-4 sm:p-5">
                <p className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">Your preset loan offer</p>
                <h2 className="text-lg font-black text-slate-900">{multi ? `Multi-Term Loan · ${months} months` : 'Single-Term Loan'}</h2>
                <p className="text-xs text-slate-600 mt-1 mb-4">These terms have been set by REGNUM. You cannot change them on this form. Please review the figures before submitting.</p>
                <div className="grid grid-cols-2 gap-3">
                  <div className="rounded-lg bg-white p-3"><p className="text-xs text-slate-500">Loan principal</p><p className="font-bold text-slate-900">{money(principal)}</p></div>
                  <div className="rounded-lg bg-white p-3"><p className="text-xs text-slate-500">Interest rate</p><p className="font-bold text-slate-900">{rate}% {multi ? 'per month' : 'for the term'}</p></div>
                  {multi ? <>
                    <div className="rounded-lg bg-white p-3"><p className="text-xs text-slate-500">Monthly principal</p><p className="font-bold text-slate-900">{money(principal / months)}</p></div>
                    <div className="rounded-lg bg-white p-3"><p className="text-xs text-slate-500">Monthly interest</p><p className="font-bold text-slate-900">{money(principal * rate / 100)}</p></div>
                    <div className="rounded-lg bg-white p-3"><p className="text-xs text-slate-500">Monthly instalment</p><p className="font-bold text-slate-900">{money(total / months)}</p></div>
                    <div className="rounded-lg bg-white p-3"><p className="text-xs text-slate-500">Total interest</p><p className="font-bold text-slate-900">{money(interest)}</p></div>
                  </> : <>
                    <div className="rounded-lg bg-white p-3"><p className="text-xs text-slate-500">Duration</p><p className="font-bold text-slate-900">{days} days</p></div>
                    <div className="rounded-lg bg-white p-3"><p className="text-xs text-slate-500">Total interest</p><p className="font-bold text-slate-900">{money(interest)}</p></div>
                  </>}
                </div>
                <div className="mt-3 rounded-lg bg-slate-900 p-3 text-white flex items-center justify-between gap-3">
                  <div><p className="text-xs text-slate-300">Total repayment</p><p className="text-xl font-black">{money(total)}</p></div>
                  {multi && <p className="text-right text-xs text-slate-300">Payable in {months} monthly instalments</p>}
                </div>
                <p className="text-[11px] text-slate-500 mt-3">Final disbursement is subject to REGNUM's review and approval. {multi ? 'Interest is calculated monthly on the original principal using flat interest.' : 'The single-term repayment is due at the end of the stated term.'}</p>
              </section>
            )
          })()}


          {!detected && (
            <div>
              <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide mb-2">Quick Check</h2>
              <p className="text-xs text-gray-500 mb-4">Enter your phone number, BVN, NIN or email to check for a previous application. Your name alone is never used to identify an existing applicant.</p>
              <div className="space-y-3">
                <input type="text" placeholder="Full Name" value={form.full_name}
                  onChange={(e) => handleChange('full_name', e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                <input type="tel" placeholder="Phone Number" value={form.phone}
                  onChange={(e) => handleChange('phone', e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                <input type="text" placeholder="BVN" value={form.bvn}
                  onChange={(e) => handleChange('bvn', e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                <input type="text" placeholder="NIN" value={form.nin}
                  onChange={(e) => handleChange('nin', e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                <input type="email" placeholder="Email" value={form.email}
                  onChange={(e) => handleChange('email', e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                <button onClick={detectReturningLoanee} disabled={detecting}
                  className="w-full text-white py-2 rounded-xl text-sm font-bold hover:opacity-90 transition disabled:opacity-50"
                  style={{ background: 'linear-gradient(135deg, #1e3a5f, #2d5282)' }}>
                  {detecting ? 'Checking...' : 'Continue'}
                </button>
              </div>
            </div>
          )}

          {detected && (
            <>
              <div>
                <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide mb-4">Personal Information</h2>
                <div className="space-y-4">
                  {[
                    { label: 'Full Name *', field: 'full_name', type: 'text' },
                    { label: 'Phone Number *', field: 'phone', type: 'tel' },
                    { label: 'Email', field: 'email', type: 'email' },
                    { label: 'Occupation *', field: 'occupation', type: 'text' },
                  ].map(item => (
                    <div key={item.field}>
                      <label className="block text-sm font-medium text-gray-700 mb-1">{item.label}</label>
                      <input type={item.type} value={form[item.field]}
                        onChange={(e) => handleChange(item.field, e.target.value)}
                        className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    </div>
                  ))}
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Home Address *</label>
                    <textarea value={form.address} onChange={(e) => handleChange('address', e.target.value)} rows={2}
                      className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>
                </div>
              </div>

              <div className="border-t pt-6">
                <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide mb-4">Identity Verification</h2>
                <p className="text-xs text-gray-500 mb-4">At least one of BVN or NIN is required.</p>
                <div className="space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">BVN</label>
                    <input type="text" value={form.bvn} onChange={(e) => handleChange('bvn', e.target.value)}
                      className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">NIN</label>
                    <input type="text" value={form.nin} onChange={(e) => handleChange('nin', e.target.value)}
                      className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>
                </div>
              </div>

              <div className="border-t pt-6">
                <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide mb-4">Disbursement Account</h2>
                <p className="text-xs text-gray-500 mb-4">Where should the loan be sent to?</p>
                <div className="space-y-4">
                  {[
                    { label: 'Bank Name *', field: 'bank_name' },
                    { label: 'Account Number *', field: 'account_number' },
                    { label: 'Account Name *', field: 'account_name' },
                  ].map(item => (
                    <div key={item.field}>
                      <label className="block text-sm font-medium text-gray-700 mb-1">{item.label}</label>
                      <input type="text" value={form[item.field]}
                        onChange={(e) => handleChange(item.field, e.target.value)}
                        className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    </div>
                  ))}
                </div>
              </div>

              <div className="border-t pt-6">
                <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide mb-4">Guarantor</h2>

                {isReturning && previousGuarantor && (
                  <div className="mb-4">
                    <div className="bg-gray-50 rounded-xl p-4 mb-4">
                      <p className="text-xs text-gray-500 mb-1">Previous Guarantor</p>
                      <p className="text-sm font-medium text-gray-800">A previous guarantor is on file.</p>
                      <p className="text-xs text-gray-500">If you keep them, they will receive a fresh consent request.</p>
                    </div>
                    <p className="text-sm font-medium text-gray-700 mb-3">What would you like to do with your guarantor?</p>
                    <div className="flex gap-3">
                      <button
                        onClick={() => setKeepGuarantor(true)}
                        className="flex-1 py-2 rounded-xl text-sm font-bold border-2 transition"
                        style={keepGuarantor === true
                          ? { background: '#1e3a5f', color: 'white', borderColor: '#1e3a5f' }
                          : { background: 'white', color: '#1e3a5f', borderColor: '#1e3a5f' }}
                      >
                        Keep Same Guarantor
                      </button>
                      <button
                        onClick={() => setKeepGuarantor(false)}
                        className="flex-1 py-2 rounded-xl text-sm font-bold border-2 transition"
                        style={keepGuarantor === false
                          ? { background: '#1e3a5f', color: 'white', borderColor: '#1e3a5f' }
                          : { background: 'white', color: '#1e3a5f', borderColor: '#1e3a5f' }}
                      >
                        Change Guarantor
                      </button>
                    </div>
                    {keepGuarantor === true && (
                      <div className="mt-3 bg-blue-50 rounded-xl p-3">
                        <p className="text-xs text-blue-700">✓ Your previous guarantor will receive a consent request for this new loan. They must approve before your application is reviewed.</p>
                      </div>
                    )}
                  </div>
                )}

                {(!isReturning || !previousGuarantor || keepGuarantor === false) && (
                  <div className="space-y-4">
                    <p className="text-xs text-gray-500">Your guarantor will receive a separate link to complete their section.</p>
                    {[
                      { label: 'Guarantor Full Name *', field: 'guarantor_name', type: 'text' },
                      { label: 'Guarantor Phone *', field: 'guarantor_phone', type: 'tel' },
                      { label: 'Guarantor Email', field: 'guarantor_email', type: 'email' },
                    ].map(item => (
                      <div key={item.field}>
                        <label className="block text-sm font-medium text-gray-700 mb-1">{item.label}</label>
                        <input type={item.type} value={form[item.field]}
                          onChange={(e) => handleChange(item.field, e.target.value)}
                          className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="border-t pt-6">
                <div className="bg-gray-50 rounded-lg p-4 text-xs text-gray-600 space-y-2">
                  <p className="font-semibold text-gray-700">Terms and Conditions</p>
                  {applicationData?.loan_structure === 'multi_term' ? (() => {
                    const principal = Number(applicationData.loan_amount_requested || 0)
                    const months = Math.max(1, Number(applicationData.multi_term_months || 1))
                    const rate = Number(applicationData.custom_interest_rate ?? settings?.standard_interest_rate ?? 18)
                    const monthlyPrincipal = Math.round((principal / months) * 100) / 100
                    const monthlyInterest = Math.round((principal * rate / 100) * 100) / 100
                    const totalInterest = monthlyInterest * (months - 1) + (principal * rate / 100)
                    const totalRepayment = principal + totalInterest
                    const method = applicationData.penalty_method || 'none'
                    const penaltyRateValue = Number(applicationData.penalty_rate || 0)
                    const fixedFee = Number(applicationData.penalty_fixed_fee || 0)
                    const graceDays = Number(applicationData.penalty_grace_days || 0)
                    const cap = applicationData.penalty_cap_per_instalment
                    const money = value => `₦${Number(value || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                    const penaltyDescription = {
                      none: 'No late-payment penalty is configured for this offer.',
                      daily_percentage: penaltyRateValue + '% per day on the unpaid balance of each overdue instalment.',
                      fixed_daily_fee: money(fixedFee) + ' for each day an instalment remains unpaid after the grace period.',
                      one_time_percentage: penaltyRateValue + '% of the unpaid instalment balance, charged once when the penalty period begins.',
                      one_time_fixed_fee: money(fixedFee) + ' once for each overdue instalment.',
                      end_of_instalment_percentage: penaltyRateValue + '% of the unpaid instalment balance at the next scheduled instalment assessment, if still unpaid.'
                    }
                    return <>
                      <p><strong>1. Loan structure and duration</strong></p>
                      <p>This is a multi-term loan lasting {months} months. The principal is divided across {months} monthly instalments. The instalment due dates will be shown in your repayment schedule after approval and disbursement.</p>
                      <p><strong>2. How interest is calculated</strong></p>
                      <p>Interest is charged at {rate}% per month on the original principal of {money(principal)}. This is flat-rate interest: the monthly interest amount is based on the original principal, not a reducing balance.</p>
                      <p>Monthly principal portion: <strong>{money(principal / months)}</strong>. Monthly interest: <strong>{money(principal * rate / 100)}</strong>. Indicative monthly instalment: <strong>{money((principal / months) + (principal * rate / 100))}</strong>.</p>
                      <p>Total interest over the full term: <strong>{money(totalInterest)}</strong>. Total scheduled repayment: <strong>{money(totalRepayment)}</strong>.</p>
                      <p><strong>3. Monthly payments and partial payments</strong></p>
                      <p>Each scheduled instalment consists of its principal portion and that month's interest. Payments are allocated to the earliest outstanding instalment first. You may pay in full or make a partial payment; any unpaid portion remains outstanding and may attract a penalty under the rules below.</p>
                      <p><strong>4. Late-payment penalties</strong></p>
                      <p><strong>Penalty selected for this loan:</strong> {penaltyDescription[method] || 'As stated in the loan agreement'}</p>
                      {method !== 'none' ? <>
                        <p>You have a grace period of <strong>{graceDays} day(s)</strong> after each instalment due date before penalty assessment begins. Penalties are calculated separately for each overdue instalment.</p>
                        <p>{method === 'daily_percentage' ? 'For a daily percentage penalty, the percentage is applied to the unpaid balance for each day it remains overdue. A payment that reduces the unpaid balance also reduces the base used for later daily percentage calculations.' : method === 'fixed_daily_fee' ? 'For a fixed daily fee, the stated amount is charged for each day the instalment remains overdue after the grace period; it is a fixed amount, not a percentage of the unpaid balance.' : method === 'one_time_percentage' ? 'The percentage is applied once to the unpaid instalment balance when the penalty period begins; it is not charged again every day.' : method === 'one_time_fixed_fee' ? 'The fixed fee is charged once for the overdue instalment; it is not charged again every day.' : 'The percentage is assessed at the next scheduled instalment assessment date if the earlier instalment still has an unpaid balance.'}</p>
                        <p><strong>Maximum penalty per instalment:</strong> {cap === null || cap === undefined || cap === '' ? 'No per-instalment cap has been configured.' : money(cap) + ' in total for each instalment.'}</p>
                        <p>Penalty charges are separate from principal and interest. They do not become loan principal and do not themselves earn interest. Paying all scheduled principal and interest may still leave a separate penalty amount payable. Any waiver must be authorised and recorded by REGNUM.</p>
                      </> : <p>No late-payment penalty is configured for this offer. You are nevertheless expected to pay each instalment by its due date.</p>}
                      <p><strong>5. Maturity and rollover</strong></p>
                      <p>A rollover is <strong>not automatic</strong> and is not guaranteed. At maturity, REGNUM may review any unpaid principal, earned but unpaid interest and outstanding penalties. If a rollover is considered, you will receive a separate proposal showing the amount to be carried forward, the proposed new loan structure, duration and interest rate.</p>
                      <p>You must review and explicitly accept the proposal before REGNUM can finalise it. You may decline. If accepted and finalised, the agreed outstanding amount becomes the principal of a new loan linked to the original loan. <strong>No new cash is disbursed</strong> as part of this process; it transfers the agreed outstanding liability into a new repayment arrangement. Your original loan and payment history remain on record.</p>
                      <p>If the outstanding amount changes after you accept—for example, because a payment is recorded—the proposal must be updated and you must consent again. Until a new arrangement is formally finalised, the original loan obligations remain in place.</p>
                    </>
                  })() : <>
                    <p>Loan structure: <strong>Single-term loan</strong></p>
                    <p>Loan Interest Rate: <strong>{displayRate}%</strong> for the term</p>
                    <p>Duration: <strong>{displayDuration} days</strong></p>
                    <p>Repayment is due at the end of the stated term. Any rollover must be separately proposed and agreed; it does not happen automatically.</p>
                    <p>Penalty for missed payment: <strong>{penaltyRate}%</strong> interest, subject to the applicable loan agreement.</p>
                  </>}
                  <p>Repayable to: <strong>{settings?.repayment_account_name}</strong> · {settings?.repayment_bank} · {settings?.repayment_account_no}</p>
                  <p>By submitting this form you confirm that you have reviewed and agree to the loan terms shown above.</p>
                </div>
              </div>

              <button onClick={handleSubmit} disabled={loading}
                className="w-full text-white py-3 rounded-xl text-sm font-bold hover:opacity-90 transition disabled:opacity-50"
                style={{ background: 'linear-gradient(135deg, #1e3a5f, #2d5282)' }}>
                {loading ? 'Submitting...' : 'Submit Application'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}