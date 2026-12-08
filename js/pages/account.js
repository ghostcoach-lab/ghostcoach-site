// GhostCoach — Account page logic
// Requires: config.js, supabase-client.js, auth.js, webhooks.js
//
// Sections: personal info, business profile, 90-day goal, session history,
// plan & billing, email preferences, danger zone.

(async () => {
  const session = await GCAuth.requireAuth('/login/');
  if (!session) return;

  const userId = session.user.id;
  const email  = session.user.email;

  // ── Helpers ────────────────────────────────────────────────────────────────
  function val(id) { const el = document.getElementById(id); return el ? el.value.trim() : ''; }
  function set(id, v) { const el = document.getElementById(id); if (el) el.value = v ?? ''; }
  function flash(msgId) {
    const el = document.getElementById(msgId);
    if (!el) return;
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 2000);
  }
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c =>
      ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
  }

  // v29 — feedback helpers
  function toast(msg) {
    let t = document.getElementById('gc-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'gc-toast';
      t.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#0F1117;color:#F7F5F0;padding:12px 22px;border-radius:999px;font-size:14px;z-index:300;opacity:0;transition:opacity .2s;font-family:"DM Sans",sans-serif;box-shadow:0 4px 20px rgba(15,17,23,0.3);';
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.style.opacity = '1';
    clearTimeout(t._timer);
    t._timer = setTimeout(() => { t.style.opacity = '0'; }, 2400);
  }
  function fmtDate(iso) {
    if (!iso) return 'the end of your current period';
    try { return new Date(iso).toLocaleDateString(undefined, { year:'numeric', month:'long', day:'numeric' }); }
    catch (e) { return 'the end of your current period'; }
  }
  function showBanner(html, kind) {
    const b = document.getElementById('gc-billing-banner');
    if (!b) return;
    b.className = 'billing-banner ' + (kind || 'success');
    b.innerHTML = html;
    b.style.display = 'block';
  }

  // ── Load all data in parallel ────────────────────────────────────────────────
  let profile = {}, userRow = {}, sessions = [], subscription = {}, newsletterRow = null;

  set('ac-email', email);

  try {
    const [pRes, uRes, sRes, subRes, nRes] = await Promise.all([
      gcSupabase.from('profiles').select('*').eq('user_id', userId).single(),
      gcSupabase.from('users').select('plan, status, stripe_customer_id').eq('id', userId).single(),
      gcSupabase.from('sessions').select('session_number, created_at, summary, action_committed, goal_progress_score')
        .eq('user_id', userId).order('created_at', { ascending: true }),
      gcSupabase.from('subscriptions').select('plan, status, current_period_end, cancel_at_period_end, stripe_sub_id')
        .eq('user_id', userId).order('current_period_end', { ascending: false }).limit(1).maybeSingle(),
      gcSupabase.from('newsletter').select('id, unsubscribed_at').eq('email', email).maybeSingle()
    ]);
    profile      = pRes.data || {};
    userRow      = uRes.data || {};
    sessions     = sRes.data || [];
    subscription = subRes.data || {};
    newsletterRow = nRes.data || null;
  } catch (e) {
    console.warn('Account data load issue:', e?.message || e);
  }

  // ── 1. Personal info ──────────────────────────────────────────────────────────
  set('ac-firstname', profile.firstname);
  set('ac-lastname',  profile.lastname);
  set('ac-phone',     profile.phone);
  set('ac-country',   profile.country);

  // Backfill safety net: if the profiles row is missing personal fields but the
  // payment step left them in sessionStorage (gc_profile), populate the form
  // from there and write them back so the data sticks. Recovers users whose
  // /payment/ write was skipped because their session hadn't hydrated yet.
  try {
    const stashed = JSON.parse(sessionStorage.getItem('gc_profile') || '{}');
    const missing = !profile.firstname && !profile.lastname && !profile.phone && !profile.country;
    const haveStash = stashed.firstname || stashed.lastname || stashed.phone || stashed.country;
    if (missing && haveStash) {
      set('ac-firstname', stashed.firstname);
      set('ac-lastname',  stashed.lastname);
      set('ac-phone',     stashed.phone);
      set('ac-country',   stashed.country);
      // Persist so it survives the sessionStorage being cleared (tab close).
      await gcSupabase.from('profiles').upsert({
        user_id:    userId,
        firstname:  stashed.firstname || null,
        lastname:   stashed.lastname  || null,
        phone:      stashed.phone     || null,
        country:    stashed.country   || null,
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id' });
    }
  } catch (e) {
    console.warn('Personal-info backfill skipped:', e?.message || e);
  }

  document.getElementById('gc-personal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('gc-personal-save');
    btn.disabled = true; btn.textContent = 'Saving…';
    try {
      await gcSupabase.from('profiles').upsert({
        user_id: userId,
        firstname: val('ac-firstname'),
        lastname:  val('ac-lastname'),
        phone:     val('ac-phone'),
        country:   val('ac-country'),
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id' });
      flash('gc-personal-msg');
      toast('Saved ✓');
    } catch (err) {
      alert('Could not save personal info: ' + (err?.message || err));
    } finally {
      btn.disabled = false; btn.textContent = 'Save changes';
    }
  });

  // ── 2. Business profile ─────────────────────────────────────────────────────
  set('ac-product',        profile.product);
  set('ac-stage',          profile.stage);
  set('ac-business-model', profile.business_model);
  set('ac-tools',          profile.tools);
  set('ac-bottleneck',     profile.bottleneck);
  set('ac-tried',          profile.tried);
  set('ac-replaces',       profile.replaces);
  set('ac-additional',     profile.additional_context);

  document.getElementById('gc-business-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('gc-business-save');
    btn.disabled = true; btn.textContent = 'Saving…';
    try {
      await gcSupabase.from('profiles').upsert({
        user_id: userId,
        product:            val('ac-product'),
        stage:              val('ac-stage'),
        business_model:     val('ac-business-model'),
        tools:              val('ac-tools'),
        bottleneck:         val('ac-bottleneck'),
        tried:              val('ac-tried'),
        replaces:           val('ac-replaces'),
        additional_context: val('ac-additional'),
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id' });
      flash('gc-business-msg');
      toast('Saved ✓');
    } catch (err) {
      alert('Could not save business profile: ' + (err?.message || err));
    } finally {
      btn.disabled = false; btn.textContent = 'Save changes';
    }
  });

  // ── 3. 90-day goal ──────────────────────────────────────────────────────────
  set('ac-goal', profile.goal_90_day);

  // Goal progress bar — shown only when the feature flag is on. Renders the
  // ABSOLUTE persisted score (no client accumulation). Direction-agnostic: the
  // CSS width transition animates a drop exactly like a rise, no drop-specific
  // styling. 0% is a calm, intentional state — never "broken".
  const goalWrap = document.querySelector('.goal-progress-wrap');
  function renderAccountGoal(score, hasSessions) {
    let pct = Number(score);
    if (!Number.isFinite(pct)) pct = 0;
    pct = Math.max(0, Math.min(100, Math.round(pct)));
    const pctEl  = document.getElementById('ac-goal-pct');
    const fillEl = document.getElementById('ac-goal-fill');
    const metaEl = document.getElementById('ac-goal-meta');
    if (pctEl)  pctEl.textContent = pct + '%';
    if (fillEl) fillEl.style.width = pct + '%';
    if (metaEl) {
      metaEl.textContent = pct === 0
        ? (hasSessions
            ? 'No real-world progress yet — that\u2019s normal early on. The score moves when your business does.'
            : 'Your progress will appear here after your first session with Marcus.')
        : 'This reflects real progress toward your 90-day goal — it moves only when your business does.';
    }
  }

  if (GC.GOAL_BAR_ENABLED && goalWrap) {
    let hasSessions = false;
    try {
      const { count } = await gcSupabase
        .from('sessions').select('id', { count: 'exact', head: true }).eq('user_id', userId);
      hasSessions = (count ?? 0) > 0;
    } catch (_) { /* non-fatal; treat as no sessions */ }
    goalWrap.style.display = 'block';
    renderAccountGoal(profile.goal_progress ?? 0, hasSessions);

    // Live update if S3 overwrites the score while the page is open (up or down).
    gcSupabase
      .channel('acct-goal-' + userId)
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'profiles',
        filter: `user_id=eq.${userId}`
      }, (payload) => renderAccountGoal(payload.new.goal_progress ?? 0, true))
      .subscribe();
  }

  document.getElementById('gc-goal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('gc-goal-save');
    btn.disabled = true; btn.textContent = 'Saving…';
    try {
      await gcSupabase.from('profiles').upsert({
        user_id: userId,
        goal_90_day: val('ac-goal'),
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id' });
      flash('gc-goal-msg');
      toast('Goal updated ✓');
    } catch (err) {
      alert('Could not save goal: ' + (err?.message || err));
    } finally {
      btn.disabled = false; btn.textContent = 'Save goal';
    }
  });

  document.getElementById('gc-goal-reset').addEventListener('click', async () => {
    if (!confirm('Reset your 90-day goal? This sets progress back to 0% and starts a fresh 90-day window.')) return;
    try {
      await gcSupabase.from('profiles').upsert({
        user_id: userId,
        goal_90_day: val('ac-goal'),
        goal_progress: 0,
        goal_start_date: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id' });
      renderAccountGoal(0, true);
      flash('gc-goal-msg');
    } catch (err) {
      alert('Could not reset goal: ' + (err?.message || err));
    }
  });

  // ── 4. Chat CTA continuity line (most recent session's commitment) ─────────
  // Session history visual block removed in v60. Sessions are still loaded
  // (above) so this continuity line keeps working.
  (function setChatContinuity() {
    const cont = document.getElementById('gc-chat-continuity');
    const sub  = document.getElementById('gc-chat-sub');
    if (!cont) return;
    if (sessions && sessions.length) {
      const last = sessions[sessions.length - 1];
      if (last && last.action_committed) {
        cont.innerHTML = 'Last session, you committed to <em>' + esc(last.action_committed) + '</em>.';
        if (sub) sub.textContent = 'Pick up where you left off — Marcus remembers.';
        return;
      }
    }
    // First-timer / no history: keep the default "ready when you are"
    cont.textContent = 'Marcus is ready when you are.';
    if (sub) sub.textContent = 'Your first session is set up from your onboarding answers.';
  })();


  // ── 5. Plan & billing ──────────────────────────────────────────────────────
  const plan = (userRow.plan || subscription.plan || 'builder').toLowerCase();
  const status = userRow.status || subscription.status || 'trial';
  const PLAN_LABELS = { builder:'Builder', operator:'Operator', lifetime:'Lifetime' };
  document.getElementById('gc-plan-pill').textContent = PLAN_LABELS[plan] || 'Builder';
  // An ended subscription has nothing left to upgrade, downgrade or cancel.
  const isEnded = ['canceled', 'cancelled', 'incomplete', 'incomplete_expired'].includes(status);
  let statusText = status;
  if (isEnded) statusText = status.startsWith('incomplete') ? 'Payment not completed' : 'Subscription ended';
  else if (subscription.cancel_at_period_end) statusText = 'Cancels at period end';
  else if (status === 'trialing' || status === 'trial') statusText = '14-day trial';
  else if (status === 'active') statusText = 'Active';
  else if (status === 'past_due') statusText = 'Payment past due';
  document.getElementById('gc-plan-status').textContent = statusText;

  // Trial end date: when the free trial ends and the first payment is taken.
  // Read in its own query so a problem here can never break the rest of the page.
  (async function showTrialEnd() {
    const note = document.getElementById('gc-trial-note');
    if (!note || !(status === 'trialing' || status === 'trial') || isEnded || subscription.cancel_at_period_end) return;
    try {
      const { data } = await gcSupabase.from('users').select('trial_end').eq('id', userId).maybeSingle();
      const end = data && data.trial_end ? new Date(data.trial_end) : null;
      if (!end || isNaN(end.getTime()) || end.getTime() <= Date.now()) return;
      const when = end.toLocaleString(undefined, { year:'numeric', month:'long', day:'numeric', hour:'2-digit', minute:'2-digit', timeZoneName:'short' });
      note.textContent = '';
      const strong = document.createElement('strong');
      strong.textContent = 'Your free trial ends on ' + when + '.';
      note.appendChild(strong);
      note.appendChild(document.createTextNode(' Your first payment is taken then. Cancel before this time and you pay nothing.'));
      note.style.display = 'block';
    } catch (e) { console.warn('Trial end date not available:', e && e.message); }
  })();

  // Buttons
  const upBtn      = document.getElementById('gc-upgrade');
  const lifeBtn    = document.getElementById('gc-lifetime');
  const downBtn    = document.getElementById('gc-downgrade');
  const cancelBtn  = document.getElementById('gc-cancel');
  const manageBtn  = document.getElementById('gc-manage-billing');
  const periodEnd  = subscription.current_period_end || null;

  function showOnly(buttons) {
    [upBtn, lifeBtn, downBtn, cancelBtn].forEach(b => { if (b) b.style.display = 'none'; });
    buttons.forEach(b => { if (b) b.style.display = ''; });
  }

  // Decide which actions are relevant for the current plan
  if (plan === 'lifetime') {
    showOnly([]);  // lifetime is permanent — no plan changes
    const pm = document.getElementById('gc-payment-method');
    if (pm) pm.textContent = 'Lifetime access — no recurring billing.';
  } else if (plan === 'operator') {
    showOnly([lifeBtn, downBtn, cancelBtn]);
  } else { // builder
    showOnly([upBtn, lifeBtn, cancelBtn]);
  }

  // Ended subscription: hide every plan-change action (they would act on a
  // subscription that no longer exists) and offer a restart through the card page.
  // Restarting is a new paid subscription — no second free trial.
  if (isEnded && plan !== 'lifetime') {
    showOnly([]);
    const restartBtn = document.getElementById('gc-restart');
    if (restartBtn) {
      restartBtn.href = '/payment/?plan=builder';   // Builder is the default; they can switch on the next page
      restartBtn.style.display = '';
    }
    const endedNote = document.getElementById('gc-scheduled-notice');
    if (endedNote) {
      endedNote.textContent = status.startsWith('incomplete')
        ? 'Your last payment was not completed, so your plan is not active yet. Restart your plan to continue.'
        : 'Your subscription has ended. Restart your plan to keep coaching with Marcus.';
      endedNote.style.display = 'block';
    }
  }

  // If a downgrade is already scheduled, surface the persistent notice
  if (!isEnded && subscription.cancel_at_period_end) {
    const note = document.getElementById('gc-scheduled-notice');
    if (note) {
      note.textContent = 'Your subscription ends ' + fmtDate(periodEnd) + '. Access continues until then.';
      note.style.display = 'block';
    }
  }

  async function postPlan(type, extra) {
    const res = await fetch(`${GC.N8N_BASE}/gc-s6-plan-change`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-gc-secret': GC.WEBHOOK_SECRET },
      body: JSON.stringify(Object.assign({ action: type, user_id: userId, email }, extra || {}))
    });
    return res;
  }

  // ── Upgrade (Builder → Operator): immediate effect, optimistic UI ──
  if (upBtn) upBtn.addEventListener('click', async () => {
    if (!confirm('Upgrade to Operator ($99/mo)? This takes effect immediately.')) return;
    upBtn.disabled = true;
    try {
      const res = await postPlan('upgrade', { new_price_id: GC.STRIPE_PRICE_OPERATOR, stripe_subscription_id: subscription.stripe_sub_id });
      if (!res.ok) throw new Error();
      document.getElementById('gc-plan-pill').textContent = 'Operator';
      document.getElementById('gc-plan-status').textContent = 'Active';
      showOnly([downBtn, cancelBtn]);
      // Refresh server-authoritative audit eligibility without a reload.
      renderPricingAudit();
      showBanner("You're now on Operator — weekly digest and pricing audit unlocked.", 'success');
    } catch (e) {
      upBtn.disabled = false;
      showBanner('Could not upgrade right now. Please try again or contact support.', 'error');
    }
  });

  // ── Downgrade (Operator → Builder): scheduled for period end ──
  if (downBtn) downBtn.addEventListener('click', async () => {
    if (!confirm('Downgrade to Builder at the end of your current period?')) return;
    downBtn.disabled = true;
    try {
      const res = await postPlan('downgrade', { new_price_id: GC.STRIPE_PRICE_BUILDER, stripe_subscription_id: subscription.stripe_sub_id });
      if (!res.ok) throw new Error();
      const dateStr = fmtDate(periodEnd);
      showBanner('Your plan changes to Builder on ' + dateStr + '. You keep Operator access until then.', 'success');
      const note = document.getElementById('gc-scheduled-notice');
      if (note) {
        note.textContent = 'Scheduled: downgrade to Builder on ' + dateStr + '. You keep Operator access until then.';
        note.style.display = 'block';
      }
    } catch (e) {
      downBtn.disabled = false;
      showBanner('Could not schedule the downgrade right now. Please try again.', 'error');
    }
  });

  // ── Lifetime upgrade: celebratory; handle cap-full failure ──
  if (lifeBtn) lifeBtn.addEventListener('click', async () => {
    if (!confirm('Get Lifetime access for $499 (one-time)? Operator features, for life.')) return;
    lifeBtn.disabled = true;
    try {
      const res = await postPlan('lifetime');
      if (res.status === 409) {
        // Founding-member cap reached
        showBanner('All 50 founding-member spots are taken. Lifetime is no longer available.', 'error');
        lifeBtn.disabled = false;
        return;
      }
      if (!res.ok) throw new Error();
      document.getElementById('gc-plan-pill').textContent = 'Lifetime';
      document.getElementById('gc-plan-status').textContent = 'Founding member';
      showOnly([]);
      // Refresh server-authoritative audit eligibility without a reload.
      renderPricingAudit();
      showBanner("You're a founding member — Operator features, for life.", 'celebrate');
    } catch (e) {
      lifeBtn.disabled = false;
      showBanner('Could not complete the Lifetime upgrade right now. Please try again.', 'error');
    }
  });

  // ── Cancel: ends at period end + win-back ──
  // Cancel: open the branded confirmation modal instead of a raw confirm().
  // The modal's "Cancel anyway" runs doCancel() — the same webhook call that
  // worked before; only the confirmation UI changed.
  const cancelModal     = document.getElementById('gc-cancel-modal');
  const cancelModalDate = document.getElementById('gc-cancel-modal-date');
  const cancelModalKeep = document.getElementById('gc-cancel-modal-keep');
  const cancelModalGo   = document.getElementById('gc-cancel-modal-confirm');

  function closeCancelModal() { if (cancelModal) cancelModal.style.display = 'none'; }

  async function doCancel() {
    closeCancelModal();
    cancelBtn.disabled = true;
    try {
      const res = await postPlan('cancel', { stripe_subscription_id: subscription.stripe_sub_id });
      if (!res.ok) throw new Error();
      const dateStr = fmtDate(periodEnd);
      showBanner('Your subscription ends ' + dateStr + '. Access continues until then.', 'success');
      document.getElementById('gc-plan-status').textContent = 'Cancels at period end';
      const wb = document.getElementById('gc-winback');
      if (wb) {
        wb.innerHTML = 'Changed your mind? You can keep your subscription and nothing will change. ' +
          '<button type="button" class="btn btn-primary" id="gc-resume">Keep my subscription</button>';
        wb.style.display = 'block';
        const resumeBtn = document.getElementById('gc-resume');
        if (resumeBtn) resumeBtn.addEventListener('click', async () => {
          resumeBtn.disabled = true;
          try {
            const r2 = await postPlan('resume');
            if (!r2.ok) throw new Error();
            wb.style.display = 'none';
            document.getElementById('gc-plan-status').textContent = 'Active';
            showBanner('Welcome back — your subscription will continue as normal.', 'success');
          } catch (e2) {
            resumeBtn.disabled = false;
            showBanner('Could not resume right now. Please try again.', 'error');
          }
        });
      }
    } catch (e) {
      cancelBtn.disabled = false;
      showBanner('Could not cancel right now. Please try again or contact support.', 'error');
    }
  }

  if (cancelBtn) cancelBtn.addEventListener('click', () => {
    // Fill the real period-end date into the modal (passed in, never hardcoded).
    if (cancelModalDate && periodEnd) cancelModalDate.textContent = fmtDate(periodEnd);
    if (cancelModal) cancelModal.style.display = 'flex';
  });
  if (cancelModalKeep) cancelModalKeep.addEventListener('click', closeCancelModal);
  if (cancelModalGo)   cancelModalGo.addEventListener('click', doCancel);
  if (cancelModal) cancelModal.addEventListener('click', (e) => {
    // Click on the dim backdrop (not the dialog) closes — same as "Keep".
    if (e.target === cancelModal) closeCancelModal();
  });

  // ── Manage billing & invoices → Stripe Customer Portal ──
  if (manageBtn) manageBtn.addEventListener('click', async () => {
    manageBtn.disabled = true;
    const orig = manageBtn.textContent;
    manageBtn.textContent = 'Opening…';
    try {
      const res = await fetch(`${GC.N8N_BASE}/gc-s6-portal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-gc-secret': GC.WEBHOOK_SECRET },
        body: JSON.stringify({ user_id: userId, email, return_url: window.location.href })
      });
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (data && data.url) {
        window.location.href = data.url;  // Stripe-hosted Customer Portal
      } else {
        throw new Error('No portal URL returned');
      }
    } catch (e) {
      manageBtn.disabled = false;
      manageBtn.textContent = orig;
      showBanner('Could not open the billing portal right now. Please try again or contact support.', 'error');
    }
  });

  // ── 5b. Quarterly pricing audit ─────────────────────────────────────────────
  // The backend is authoritative for entitlement and cooldown timing. The
  // adapter keeps this section hidden until it receives a valid visible state.
  // Builder users never reach the adapter: the audit is not on their plan, so
  // they see a locked explanation with an Upgrade button instead.
  const auditUpgradeBtn = document.getElementById('gc-audit-upgrade');
  // The button only forwards to the existing Upgrade button, so the confirm
  // prompt and the plan-change request stay in exactly one place.
  if (auditUpgradeBtn) auditUpgradeBtn.addEventListener('click', () => { if (upBtn) upBtn.click(); });

  function isBuilderPlan() {
    // Read from the plan pill: the Upgrade handler updates it, so this stays
    // right after an in-page upgrade without any change to billing code.
    const pill = document.getElementById('gc-plan-pill');
    return !!pill && pill.textContent.trim() === 'Builder';
  }

  function dateOnlyToLocal(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof value === 'string' ? value : '');
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
  }

  // Shows the most recent saved Verdict. Reads only this user's own rows
  // (RLS: pricing_audits_select_own). Text goes in via textContent only.
  async function renderLastVerdict() {
    const card = document.getElementById('gc-audit-verdict');
    if (!card) return;
    card.style.display = 'none';
    try {
      const { data, error } = await gcSupabase
        .from('pricing_audits')
        .select('verdict_action, verdict_number, verdict_deadline, verdict_reasoning, completed_at')
        .eq('user_id', userId)
        .order('completed_at', { ascending: false })
        .limit(1);
      if (error || !Array.isArray(data) || data.length === 0) return;
      const v = data[0];
      const label = { raise: 'Raise', hold: 'Hold', restructure: 'Restructure' }[v.verdict_action];
      if (!label || !v.verdict_reasoning) return;

      document.getElementById('gc-audit-verdict-title').textContent =
        v.verdict_number ? label + ': ' + v.verdict_number : label;
      document.getElementById('gc-audit-verdict-why').textContent = v.verdict_reasoning;
      const deadline = dateOnlyToLocal(v.verdict_deadline);
      document.getElementById('gc-audit-verdict-meta').textContent =
        'Given on ' + fmtDate(v.completed_at) + (deadline ? ' · Act by ' + fmtDate(deadline) : '');
      card.style.display = 'block';
    } catch (e) {
      console.warn('Last pricing verdict unavailable:', e && e.message ? e.message : e);
    }
  }

  async function renderPricingAudit() {
    const section = document.getElementById('gc-audit-section');
    if (!section) return;
    const locked = document.getElementById('gc-audit-locked');
    const help = document.getElementById('gc-audit-help');
    const dates = document.getElementById('gc-audit-dates');
    const cta = document.getElementById('gc-audit-cta');
    const gated = document.getElementById('gc-audit-gated');
    if (locked) locked.style.display = 'none';
    if (help) help.style.display = 'none';

    if (GC.PRICING_AUDIT_ENABLED === true && isBuilderPlan()) {
      if (cta) cta.style.display = 'none';
      if (gated) gated.style.display = 'none';
      if (dates) dates.style.display = 'none';
      section.style.display = 'block';
      if (locked) locked.style.display = 'block';
      if (help) help.style.display = 'block';
      await renderLastVerdict();
      return;
    }

    if (dates) dates.style.display = '';
    await GCPricingAudit.loadAndRender({
      enabled: GC.PRICING_AUDIT_ENABLED,
      supabase: gcSupabase,
      formatDate: fmtDate,
      elements: {
        section,
        last: document.getElementById('gc-audit-last'),
        next: document.getElementById('gc-audit-next'),
        cta,
        gated
      }
    });
    const verdictCard = document.getElementById('gc-audit-verdict');
    if (section.style.display === 'none') {
      if (verdictCard) verdictCard.style.display = 'none';
      return;
    }
    if (help && cta && cta.style.display !== 'none') help.style.display = 'block';
    await renderLastVerdict();
  }
  renderPricingAudit();

  // ── 6. Email preferences ─────────────────────────────────────────────────────
  const nlToggle = document.getElementById('gc-newsletter-toggle');
  const subscribed = newsletterRow && !newsletterRow.unsubscribed_at;
  nlToggle.checked = !!subscribed;
  nlToggle.addEventListener('change', async () => {
    const wantOn = nlToggle.checked;
    const prevChecked = !wantOn;
    nlToggle.disabled = true;
    try {
      const { error } = await gcSupabase.from('newsletter').upsert({
        user_id:         userId,
        email:           email,
        source:          'account_prefs',
        unsubscribed_at: wantOn ? null : new Date().toISOString()
      }, { onConflict: 'email' });
      if (error) throw error;
      toast('Updated ✓');
    } catch (err) {
      console.warn('Newsletter pref save failed:', err?.message || err);
      nlToggle.checked = prevChecked;
      toast('Could not save — please try again');
    } finally {
      nlToggle.disabled = false;
    }
    if (wantOn) {
      fetch(`${GC.N8N_BASE}/gc-s8-signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-gc-secret': GC.WEBHOOK_SECRET },
        body: JSON.stringify({ email, user_id: userId, source: 'account_prefs' })
      }).catch(err => console.warn('Newsletter Beehiiv sync failed (non-blocking):', err?.message || err));
    }
  });

  // ── 7. Danger zone ──────────────────────────────────────────────────────────
  const deleteModal   = document.getElementById('gc-delete-modal');
  const deleteInput   = document.getElementById('gc-delete-confirm');
  const deleteConfirm = document.getElementById('gc-delete-confirm-btn');
  const deleteCancel  = document.getElementById('gc-delete-cancel');

  document.getElementById('gc-delete-account').addEventListener('click', () => {
    deleteInput.value = '';
    deleteConfirm.disabled = true;
    deleteModal.style.display = 'flex';
    deleteInput.focus();
  });
  deleteCancel.addEventListener('click', () => { deleteModal.style.display = 'none'; });
  deleteModal.addEventListener('click', (e) => { if (e.target === deleteModal) deleteModal.style.display = 'none'; });
  deleteInput.addEventListener('input', () => {
    deleteConfirm.disabled = (deleteInput.value.trim().toUpperCase() !== 'DELETE');
  });
  deleteConfirm.addEventListener('click', async () => {
    deleteConfirm.disabled = true;
    deleteConfirm.textContent = 'Deleting…';
    try {
        const res = await fetch(`${GC.N8N_BASE}/gc-s6-plan-change`, {
           method: 'POST',
           headers: { 'Content-Type': 'application/json', 'x-gc-secret': GC.WEBHOOK_SECRET },
           body: JSON.stringify({ action: 'gdpr_delete', user_id: userId, email, stripe_subscription_id: subscription.stripe_sub_id || null })
         });
      if (!res.ok) throw new Error('Request failed');
      // Show the "deleted" confirmation, then sign out
      const ov = document.createElement('div');
      ov.className = 'deleted-overlay';
      ov.innerHTML = '<h2>Your account has been deleted.</h2>';
      document.body.appendChild(ov);
      setTimeout(() => { GCAuth.signOut(); }, 2200);
    } catch (err) {
      deleteConfirm.disabled = false;
      deleteConfirm.textContent = 'Delete my account';
      deleteModal.style.display = 'none';
      alert('Could not delete account right now. Please contact support.');
    }
  });

  // ── Log out ────────────────────────────────────────────────────────────────
  document.getElementById('gc-logout').addEventListener('click', async (e) => {
    e.preventDefault();
    await GCAuth.signOut();
  });
})();
