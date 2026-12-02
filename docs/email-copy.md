# Email copy required by the lawyer (sent by n8n, not by the website)

These emails are built in your n8n workflows, which I cannot open. Send me the workflow JSON exports and the current email HTML and I will edit them exactly. Until then, paste the text below into the existing email nodes. Every value in [brackets] must come from the Stripe event, not be typed in.

## 1. Trial-start email (n8n S5, event `customer.subscription.created` with status trialing)
Subject: Your GhostCoach trial has started
Body:
- Plan: [Builder or Operator]
- Price after the trial: [US$ amount from the Stripe price]/month
- Free until: [trial_end date and time, with time zone]
- First charge: [trial_end date], then every month until you cancel
- How to cancel: Account → Plan & billing (link https://getghostcoach.com/account/). Cancel before [trial_end date and time] and you pay nothing.
Signed "GhostCoach" (not "Marcus"). Footer: company name, address, VAT number, link to Terms and Privacy Policy.

## 2. Cancellation email (n8n S6 cancel, after Stripe confirms `cancel_at_period_end = true`)
Subject: Your GhostCoach cancellation is confirmed
Body (trial): Your access continues until [period end date]. You won't be charged.
Body (paid): Your access continues until [period end date]. You won't be charged again.
Add: "Changed your mind? Keep your subscription in Account → Plan & billing before [period end date]."

## 3. Trial reminder email (does not exist yet; needs a new S5 route)
Stripe sends `customer.subscription.trial_will_end` three days before the trial ends. Add that event to the Stripe webhook endpoint, add a route in S5, and send:
Subject: Your GhostCoach trial ends on [trial end date]
Body: Your free trial ends on [date, time, time zone]. Then US$[price]/month is charged automatically. To avoid the charge, cancel before then in Account → Plan & billing.
Until this exists, the page must not promise a reminder (it does not now: the sentence was removed).
