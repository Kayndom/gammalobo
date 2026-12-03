import { useState, useEffect } from 'react'
import MainLayout from '../layouts/MainLayout'
import { supabase } from '../lib/supabase'
import { logApplicationToSheets, logLoaneeToSheets } from '../lib/sheets'

function ActiveLoanWarning({ applicantId }) {
  const [hasActive, setHasActive] = useState(false)
  useEffect(() => {
    async function check() {
      const { data } = await supabase
        .from('loans').select('id')
        .eq('applicant_id', applicantId).eq('status', 'active').maybeSingle()
      if (data) setHasActive(true)
    }
    check()
  }, [applicantId])
  if (!hasActive) return null
  return <p className="text-xs text-orange-500 font-medium mt-1">⚠️ This loanee has an active loan</p>
}

function ApplicationDetail({ app, onClose }) {
  if (!app) return null
  return (
    <div className="fixed inset-0 z-[60] bg-slate-950/55 backdrop-blur-[2px] flex items-end sm:items-center justify-center p-0 sm:p-5" onClick={onClose}>
      <section role="dialog" aria-modal="true" aria-label="Application details" onClick={e => e.stopPropagation()} className="bg-white w-full sm:max-w-2xl rounded-t-2xl sm:rounded-xl shadow-2xl overflow-y-auto" style={{ maxHeight: '94dvh' }}>
        <div className="p-5 sm:p-6 border-b border-slate-200 flex justify-between items-center sticky top-0 bg-white/95 backdrop-blur z-10">
          <div><p className="text-xs uppercase tracking-wide text-slate-500 font-semibold">Application record</p><h2 className="font-bold text-lg text-slate-900 mt-1">Application Details</h2></div>
          <button type="button" onClick={onClose} aria-label="Close application details" className="w-9 h-9 shrink-0 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">×</button>
        </div>
        <div className="p-5 sm:p-6 space-y-5">
          <div>
            <p className="text-xs font-bold text-gray-500 uppercase tracking-wide mb-3">Loan Info</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="bg-gray-50 rounded-lg p-3">
                <p className="text-xs text-gray-400">Amount Requested</p>
                <p className="font-bold text-gray-800">₦{Number(app.loan_amount_requested).toLocaleString()}</p>
              </div>
              <div className="bg-gray-50 rounded-lg p-3">
                <p className="text-xs text-gray-400">Status</p>
                <p className="font-bold text-gray-800">{app.status?.replace(/_/g, ' ').toUpperCase()}</p>
              </div>
              <div className="bg-slate-50 rounded-lg p-3">
                <p className="text-xs text-gray-400">Requested Loan Structure</p>
                <p className="font-bold text-gray-800">{app.loan_structure === 'multi_term' ? `Multi-Term · ${app.multi_term_months || '—'} months` : 'Single-Term'}</p>
              </div>
              {app.custom_interest_rate && (
                <div className="bg-orange-50 rounded-lg p-3">
                  <p className="text-xs text-gray-400">Custom Rate</p>
                  <p className="font-bold text-orange-600">{app.custom_interest_rate}%</p>
                </div>
              )}
              {app.custom_duration_days && (
                <div className="bg-orange-50 rounded-lg p-3">
                  <p className="text-xs text-gray-400">Custom Duration</p>
                  <p className="font-bold text-orange-600">{app.custom_duration_days} days</p>
                </div>
              )}
            </div>
          </div>

          <div>
            <p className="text-xs font-bold text-gray-500 uppercase tracking-wide mb-3">Loanee Information</p>
            <div className="space-y-2">
              {[
                { label: 'Full Name', value: app.applicants?.full_name },
                { label: 'Phone', value: app.applicants?.phone },
                { label: 'Email', value: app.applicants?.email },
                { label: 'Address', value: app.applicants?.address },
                { label: 'Occupation', value: app.applicants?.occupation },
                { label: 'BVN', value: app.applicants?.bvn },
                { label: 'NIN', value: app.applicants?.nin },
                { label: 'Bank', value: app.applicants?.bank_name },
                { label: 'Account Number', value: app.applicants?.account_number },
                { label: 'Account Name', value: app.applicants?.account_name },
              ].map((item, i) => item.value && item.value !== 'Pending' && (
                <div key={i} className="flex justify-between items-start bg-gray-50 rounded-lg px-3 py-2">
                  <p className="text-xs text-gray-400 w-32 flex-shrink-0">{item.label}</p>
                  <p className="text-xs font-semibold text-gray-800 text-right">{item.value}</p>
                </div>
              ))}
            </div>
          </div>

          {app.guarantors && (
            <div>
              <p className="text-xs font-bold text-gray-500 uppercase tracking-wide mb-3">Guarantor Information</p>
              <div className="space-y-2">
                {[
                  { label: 'Full Name', value: app.guarantors?.full_name },
                  { label: 'Phone', value: app.guarantors?.phone },
                  { label: 'Email', value: app.guarantors?.email },
                  { label: 'Address', value: app.guarantors?.address },
                  { label: 'Occupation', value: app.guarantors?.occupation },
                  { label: 'BVN', value: app.guarantors?.bvn },
                  { label: 'NIN', value: app.guarantors?.nin },
                  { label: 'Relationship', value: app.guarantors?.relationship },
                ].map((item, i) => item.value && (
                  <div key={i} className="flex justify-between items-start bg-gray-50 rounded-lg px-3 py-2">
                    <p className="text-xs text-gray-400 w-32 flex-shrink-0">{item.label}</p>
                    <p className="text-xs font-semibold text-gray-800 text-right">{item.value}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {app.rejection_reason && (
            <div className="bg-red-50 rounded-lg p-3">
              <p className="text-xs font-bold text-red-600 mb-1">Rejection Reason</p>
              <p className="text-xs text-red-700">{app.rejection_reason}</p>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}

export default function Applications() {
  const [applications, setApplications] = useState([])
  const [loading, setLoading] = useState(true)
  const [generating, setGenerating] = useState(false)
  const [newLink, setNewLink] = useState('')
  const [loanAmount, setLoanAmount] = useState('')
  const [showNewLink, setShowNewLink] = useState(false)
  const [copiedLink, setCopiedLink] = useState('')
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [customRate, setCustomRate] = useState('')
  const [customDuration, setCustomDuration] = useState('')
  const [viewApp, setViewApp] = useState(null)

  useEffect(() => { fetchApplications() }, [])

  async function fetchApplications() {
    const { data } = await supabase
      .from('applications')
      .select(`*, applicants(*), guarantors(*)`)
      .order('created_at', { ascending: false })
    if (data) setApplications(data)
    setLoading(false)
  }

  function getWhatsAppLink(app, settings) {
    const rawPhone = app.guarantors?.phone || ''
    const phone = rawPhone.startsWith('0') ? '234' + rawPhone.slice(1) : rawPhone
    const rate = app.custom_interest_rate || settings?.standard_interest_rate || 18
    const duration = app.custom_duration_days || settings?.loan_duration_days || 30
    const message = `Hello ${app.guarantors?.full_name}, you have been listed as a guarantor for a loan application on ${settings?.business_name || 'Regnum Ventures'}. The loan is at ${rate}% interest for ${duration} days. Please complete your guarantor form here: ${window.location.origin}/guarantor/${app.guarantor_token}`
    return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`
  }

  async function generateApplicationLink() {
    if (!loanAmount) return
    setGenerating(true)
    try {
      const { data: applicant, error: applicantError } = await supabase
        .from('applicants').insert({ full_name: 'Pending', phone: 'Pending' }).select().single()
      if (applicantError) throw applicantError
      const loaneeToken = crypto.randomUUID()
      const { error: appError } = await supabase.from('applications').insert({
        applicant_id: applicant.id,
        loan_amount_requested: parseFloat(loanAmount.replace(/,/g, '')),
        status: 'pending_loanee',
        loanee_token: loaneeToken,
        custom_interest_rate: customRate ? parseFloat(customRate) : null,
        custom_duration_days: customDuration ? parseInt(customDuration) : null,
      })
      if (appError) throw appError
      const link = `${window.location.origin}/apply/${loaneeToken}`
      setNewLink(link)
      setShowNewLink(true)
      setLoanAmount('')
      setCustomRate('')
      setCustomDuration('')
      fetchApplications()
    } catch (err) { console.error(err) }
    setGenerating(false)
  }

  async function updateStatus(id, status, rejectionReason = null) {
    const update = { status, reviewed_at: new Date().toISOString() }
    if (rejectionReason) update.rejection_reason = rejectionReason
    await supabase.from('applications').update(update).eq('id', id)
    if (status === 'approved') {
      const app = applications.find(a => a.id === id)
      if (app) {
        await logApplicationToSheets(app, app.applicants, app.guarantors)
        await logLoaneeToSheets(app.applicants)
      }
    }
    fetchApplications()
  }

  async function deleteApplication(app) {
    try {
      if (app.guarantor_id) {
        await supabase.from('guarantors').delete().eq('id', app.guarantor_id)
      }
      await supabase.from('applications').delete().eq('id', app.id)
      if (app.applicant_id) {
        await supabase.from('applicants').delete().eq('id', app.applicant_id)
      }
      fetchApplications()
    } catch (err) {
      console.error('Delete error:', err)
      alert('Error deleting: ' + err.message)
    }
  }

  function copyLink(link) {
    navigator.clipboard.writeText(link)
    setCopiedLink(link)
    setTimeout(() => setCopiedLink(''), 2000)
  }

  function getStatusBadge(status) {
    const styles = {
      pending_loanee: 'bg-yellow-100 text-yellow-700',
      pending_guarantor: 'bg-blue-100 text-blue-700',
      pending_review: 'bg-purple-100 text-purple-700',
      approved: 'bg-green-100 text-green-700',
      rejected: 'bg-red-100 text-red-700',
      cancelled: 'bg-gray-100 text-gray-500',
    }
    const labels = {
      pending_loanee: 'Awaiting Loanee',
      pending_guarantor: 'Awaiting Guarantor',
      pending_review: 'Pending Review',
      approved: 'Approved',
      rejected: 'Rejected',
      cancelled: 'Cancelled',
    }
    return (
      <span className={`px-2 py-1 rounded-full text-xs font-medium ${styles[status] || 'bg-gray-100 text-gray-600'}`}>
        {labels[status] || status}
      </span>
    )
  }

  const [appSettings, setAppSettings] = useState(null)
  useEffect(() => {
    supabase.from('settings').select('*').single().then(({ data }) => {
      if (data) setAppSettings(data)
    })
  }, [])

  return (
    <MainLayout>
      <div className="max-w-7xl mx-auto">

        <div className="flex flex-wrap justify-between items-end gap-3 mb-7">
          <div>
            <p className="text-xs uppercase tracking-[.14em] font-semibold text-slate-500 mb-1">WORKSPACE</p><h1 className="text-2xl font-bold text-slate-800">Applications</h1>
            <p className="text-slate-500 text-sm">Generate links and manage loan applications</p>
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 sm:p-6 mb-5">
          <div className="mb-4"><h2 className="text-sm font-bold text-slate-800">Create an application link</h2><p className="text-xs text-slate-500 mt-1">Set the requested amount and any agreement-specific terms. Leave custom terms blank to use your defaults.</p></div>
          <div className="space-y-3">
            <input
              type="text"
              placeholder="Enter loan amount e.g. 120,000"
              value={loanAmount}
              onChange={(e) => {
                const raw = e.target.value.replace(/,/g, '')
                if (!isNaN(raw) || raw === '') {
                  setLoanAmount(raw === '' ? '' : Number(raw).toLocaleString())
                }
              }}
              className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-500"
            />
            <div className="flex gap-3">
              <div className="flex-1">
                <label className="block text-xs font-medium text-gray-500 mb-1">Custom Interest Rate (%) — leave blank for default ({appSettings?.standard_interest_rate || 18}%)</label>
                <input
                  type="number"
                  placeholder={`Default: ${appSettings?.standard_interest_rate || 18}%`}
                  value={customRate}
                  onChange={(e) => setCustomRate(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-500"
                />
              </div>
              <div className="flex-1">
                <label className="block text-xs font-medium text-gray-500 mb-1">Custom Duration (days) — leave blank for default ({appSettings?.loan_duration_days || 30} days)</label>
                <input
                  type="number"
                  placeholder={`Default: ${appSettings?.loan_duration_days || 30} days`}
                  value={customDuration}
                  onChange={(e) => setCustomDuration(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-500"
                />
              </div>
            </div>
            <button
              onClick={generateApplicationLink}
              disabled={generating || !loanAmount}
              className="w-full text-white px-6 py-2 rounded-lg text-sm font-medium hover:opacity-90 transition disabled:opacity-50"
              style={{ background: '#24384b' }}
            >
              {generating ? 'Generating...' : 'Generate Link'}
            </button>
          </div>

          {showNewLink && newLink && (
            <div className="mt-4 p-4 bg-green-50 rounded-lg">
              <p className="text-sm font-medium text-green-700 mb-2">Application link generated. Send this to the loanee:</p>
              <div className="flex gap-2">
                <input type="text" value={newLink} readOnly className="flex-1 border border-green-300 rounded-lg px-3 py-2 text-sm bg-white" />
                <button onClick={() => copyLink(newLink)} className="bg-green-600 text-white px-4 py-2 rounded-lg text-sm hover:bg-green-700 transition">
                  {copiedLink === newLink ? 'Copied!' : 'Copy'}
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="p-5 sm:p-6 border-b border-slate-200">
            <h2 className="text-sm font-semibold text-gray-700 mb-3">All Applications</h2>
            <input
              type="text"
              placeholder="Search by name or phone..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-500"
            />
            <div className="flex gap-2 mt-4 overflow-x-auto pb-1">
              {[
                { value: 'all', label: 'All', count: applications.length },
                { value: 'pending_loanee', label: 'Awaiting applicant', count: applications.filter(a => a.status === 'pending_loanee').length },
                { value: 'pending_guarantor', label: 'Awaiting guarantor', count: applications.filter(a => a.status === 'pending_guarantor').length },
                { value: 'pending_review', label: 'Review', count: applications.filter(a => a.status === 'pending_review').length },
                { value: 'approved', label: 'Approved', count: applications.filter(a => a.status === 'approved').length },
                { value: 'rejected', label: 'Rejected', count: applications.filter(a => a.status === 'rejected').length },
                { value: 'cancelled', label: 'Cancelled', count: applications.filter(a => a.status === 'cancelled').length },
              ].map(tab => (
                <button key={tab.value} type="button" onClick={() => setStatusFilter(tab.value)} className={`whitespace-nowrap px-3 py-2 rounded-md text-xs font-semibold border transition ${statusFilter === tab.value ? 'bg-slate-800 text-white border-slate-800' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}`}>
                  {tab.label} <span className={statusFilter === tab.value ? 'text-slate-300' : 'text-slate-400'}>{tab.count}</span>
                </button>
              ))}
            </div>
          </div>

          {loading ? (
            <div className="p-6 text-center text-gray-500 text-sm">Loading...</div>
          ) : applications.length === 0 ? (
            <div className="p-6 text-center text-gray-500 text-sm">No applications yet</div>
          ) : (
            <div className="divide-y">
              {applications.filter(app => (statusFilter === 'all' || app.status === statusFilter) && (
                app.applicants?.full_name?.toLowerCase().includes(search.toLowerCase()) ||
                app.applicants?.phone?.includes(search)
              )).map((app) => (
                <div key={app.id} className="p-5 sm:p-6 hover:bg-slate-50/70 transition-colors">
                  <div className="flex justify-between items-start">
                    <div className="space-y-1">
                      <div className="flex items-center gap-3 flex-wrap">
                        <p className="font-medium text-gray-800">
                          {app.applicants?.full_name === 'Pending' ? 'Awaiting applicant...' : app.applicants?.full_name}
                        </p>
                        {getStatusBadge(app.status)}
                      </div>
                      <p className="text-sm text-gray-500">
                        Loan Amount: <span className="font-medium text-gray-700">₦{Number(app.loan_amount_requested).toLocaleString()}</span>
                      </p>
                      <p className="text-sm text-gray-500">Requested Structure: <span className="font-medium text-slate-700">{app.loan_structure === 'multi_term' ? `Multi-Term · ${app.multi_term_months || '—'} months` : 'Single-Term'}</span></p>
                      {app.custom_interest_rate && (
                        <p className="text-sm text-gray-500">Custom Rate: <span className="font-medium text-orange-600">{app.custom_interest_rate}%</span></p>
                      )}
                      {app.custom_duration_days && (
                        <p className="text-sm text-gray-500">Custom Duration: <span className="font-medium text-orange-600">{app.custom_duration_days} days</span></p>
                      )}
                      {app.applicants?.phone !== 'Pending' && (
                        <p className="text-sm text-gray-500">Phone: {app.applicants?.phone}</p>
                      )}
                      {app.guarantors && (
                        <p className="text-sm text-gray-500">Guarantor: {app.guarantors?.full_name}</p>
                      )}
                      {app.status === 'pending_review' && app.applicants?.full_name !== 'Pending' && (
                        <ActiveLoanWarning applicantId={app.applicant_id} />
                      )}
                      {app.rejection_reason && (
                        <p className="text-xs text-red-500">Reason: {app.rejection_reason}</p>
                      )}
                      <p className="text-xs text-gray-400">
                        {new Date(app.created_at).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}
                      </p>
                      <button onClick={() => setViewApp(app)} className="text-xs text-blue-600 font-medium hover:underline">
                        View Details
                      </button>
                    </div>

                    <div className="flex flex-col gap-2 items-end">
                      {app.status === 'pending_loanee' && (
                        <button
                          onClick={() => copyLink(`${window.location.origin}/apply/${app.loanee_token}`)}
                          className="text-xs bg-gray-100 text-gray-600 px-3 py-1 rounded-lg hover:bg-gray-200 transition"
                        >
                          {copiedLink === `${window.location.origin}/apply/${app.loanee_token}` ? 'Copied!' : 'Copy Loanee Link'}
                        </button>
                      )}
                      {app.status === 'pending_guarantor' &&
  (app.guarantor_token || app.guarantor_consent_token) && (
    <div className="flex flex-col gap-1">
      {app.keep_guarantor && app.guarantor_consent_token ? (
        <>
          <button
            onClick={() =>
              copyLink(
                `${window.location.origin}/consent/${app.guarantor_consent_token}`
              )
            }
            className="text-xs bg-slate-100 text-blue-600 px-3 py-1 rounded-lg hover:bg-blue-100 transition"
          >
            {copiedLink ===
            `${window.location.origin}/consent/${app.guarantor_consent_token}`
              ? 'Copied!'
              : 'Copy Consent Link'}
          </button>

          <a
            href={(() => {
              const rawPhone = app.guarantors?.phone || '';
              const phone = rawPhone.startsWith('0')
                ? '234' + rawPhone.slice(1)
                : rawPhone;

              const rate =
                app.custom_interest_rate ||
                appSettings?.standard_interest_rate ||
                18;

              const duration =
                app.custom_duration_days ||
                appSettings?.loan_duration_days ||
                30;

              const message = `Hello ${app.guarantors?.full_name}, ${app.applicants?.full_name} has applied for a new loan on ${
                appSettings?.business_name || 'Regnum Ventures'
              } and listed you as guarantor again. Please consent here: ${
                window.location.origin
              }/consent/${
                app.guarantor_consent_token
              } — Loan: ₦${Number(
                app.loan_amount_requested
              ).toLocaleString()} at ${rate}% for ${duration} days.`;

              return `https://wa.me/${phone}?text=${encodeURIComponent(
                message
              )}`;
            })()}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs bg-green-500 text-white px-3 py-1 rounded-lg hover:bg-green-600 transition text-center"
          >
            Send Consent via WhatsApp
          </a>
        </>
      ) : (
        <div className="flex flex-col gap-1">
          <button
            onClick={() =>
              copyLink(
                `${window.location.origin}/guarantor/${app.guarantor_token}`
              )
            }
            className="text-xs bg-slate-100 text-blue-600 px-3 py-1 rounded-lg hover:bg-blue-100 transition"
          >
            {copiedLink ===
            `${window.location.origin}/guarantor/${app.guarantor_token}`
              ? 'Copied!'
              : 'Copy Guarantor Link'}
          </button>

          <a
            href={getWhatsAppLink(app, appSettings)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs bg-green-500 text-white px-3 py-1 rounded-lg hover:bg-green-600 transition text-center"
          >
            Send via WhatsApp
          </a>
        </div>
      )}
    </div>
  )}
                      {app.status === 'pending_review' && (
                        <div className="flex gap-2">
                          <button
                            onClick={() => updateStatus(app.id, 'approved')}
                            className="text-xs bg-green-600 text-white px-3 py-1 rounded-lg hover:bg-green-700 transition"
                          >
                            Approve
                          </button>
                          <button
                            onClick={() => {
                              const reason = prompt('Reason for rejection?')
                              if (reason) updateStatus(app.id, 'rejected', reason)
                            }}
                            className="text-xs bg-red-500 text-white px-3 py-1 rounded-lg hover:bg-red-600 transition"
                          >
                            Reject
                          </button>
                        </div>
                      )}
                      {app.status === 'rejected' && (
                        <button
                          onClick={() => updateStatus(app.id, 'pending_review')}
                          className="text-xs bg-gray-500 text-white px-3 py-1 rounded-lg hover:bg-gray-600 transition"
                        >
                          Reconsider
                        </button>
                      )}
                      {['pending_loanee', 'pending_guarantor', 'pending_review'].includes(app.status) && (
                        <button
                          onClick={() => {
                            if (window.confirm('Cancel this application?')) updateStatus(app.id, 'cancelled')
                          }}
                          className="text-xs bg-red-100 text-red-600 px-3 py-1 rounded-lg hover:bg-red-200 transition"
                        >
                          Cancel
                        </button>
                      )}
                      {app.status === 'cancelled' && (
                        <div className="flex flex-col gap-1">
                          <button
                            onClick={() => updateStatus(app.id, 'pending_review')}
                            className="text-xs bg-gray-100 text-gray-600 px-3 py-1 rounded-lg hover:bg-gray-200 transition"
                          >
                            Restore
                          </button>
                          <button
                            onClick={() => {
                              if (window.confirm('Permanently delete this application? This cannot be undone.')) {
                                deleteApplication(app)
                              }
                            }}
                            className="text-xs bg-red-600 text-white px-3 py-1 rounded-lg hover:bg-red-700 transition"
                          >
                            Delete
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <ApplicationDetail app={viewApp} onClose={() => setViewApp(null)} />

      </div>
    </MainLayout>
  )
}