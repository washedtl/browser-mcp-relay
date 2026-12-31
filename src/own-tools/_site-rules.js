// _site-rules.js — the signs site_report knows a product by.
//
// A rule: { name, what, …signs, maybe: {…signs} }. One sign is enough.
//   host    names of the product's own servers (subdomains included)
//   url     regex on host + path of a request ("www.shop.com/_next/static/x.js")
//   api     the same, on requests for data only (XHR, fetch, WebSocket, event stream)
//   body    regex on a request body
//   sends   regex on the name of a request header
//   header  response headers of the site itself: { name: regex on the value | true }.
//           The report shows what the regex matched; true is for an id, which it doesn't show
//   cookie  regex on the name of a cookie the site has
//   dom     CSS selectors; global: names on window; prop: regex on what a
//           framework leaves on the page's elements
// A cookie, and anything under `maybe`, only makes it likely: a cookie can be
// left from long ago, and the signs under `maybe` are not one product's alone.
//
// Kept short: what is on the shops and tools this relay is used on, and only
// signs seen on a real site or in the vendor's own docs. Each rule has an
// example in test/site-report.test.js.

"use strict";

module.exports = {
  botProtection: [
    { name: "PerimeterX (HUMAN)", what: "bot blocking", host: ["perimeterx.net", "px-cloud.net", "px-cdn.net", "px-client.net"], url: /\/px[a-z0-9]{8}\/(init\.js|xhr\/)/i, cookie: /^(_px\w*|pxcts)$/, global: ["_pxAppId"], maybe: { url: /^[^/]+\/(?=[a-z]*\d)[a-z0-9]{8}\/(init\.js|xhr\/api\/v\d\/collector)$/i } },
    { name: "Akamai Bot Manager", what: "bot blocking", body: /"sensor_data"\s*:\s*"/, url: /^[^/]+\/(_sec\/cp_challenge|akam\/\d+)\//, cookie: /^(_abck|ak_bmsc|bm_(sz|sv|mi|s|so|ss|lso))$/ },
    { name: "Cloudflare bot checks", what: "bot blocking", url: /^(?!challenges\.cloudflare\.com\/)[^/]+\/cdn-cgi\/challenge-platform\//, header: { "cf-mitigated": /.+/ }, cookie: /^(__cf_bm|cf_clearance)$/ },
    { name: "DataDome", what: "bot blocking", host: ["datadome.co", "captcha-delivery.com"], header: { "x-datadome": /.+/, "x-dd-b": true }, cookie: /^datadome$/ },
    { name: "Kasada", what: "bot blocking", url: /\/149e9513-01fa-4fb0-aad4-566afd725d1b\/2d206a39-8ed7-437e-a3be-862e0f06eea3\//, sends: /^x-kpsdk-/i, cookie: /^KP_UIDz/ },
    { name: "Imperva (Incapsula)", what: "bot blocking", url: /\/_Incapsula_Resource/, header: { "x-iinfo": true, "x-cdn": /imperva|incapsula/i }, cookie: /^(visid_incap_|incap_ses_|nlbi_|reese84$|___utmvc$)/ },
    { name: "F5 / Shape", what: "bot blocking", host: ["zeronaught.com"], cookie: /^TS[0-9a-f]{8}/, maybe: { sends: /^x-[a-z0-9]{8}-[abcdfz]$/i } },
    { name: "AWS WAF", what: "bot blocking", host: ["awswaf.com"], header: { "x-amzn-waf-action": /.+/ }, cookie: /^aws-waf-token$/ },
    { name: "Queue-it", what: "waiting room", host: ["queue-it.net"], cookie: /^QueueIT/ },
    { name: "Cloudflare Turnstile", what: "captcha", url: /^challenges\.cloudflare\.com\/turnstile\// },
    { name: "reCAPTCHA", what: "captcha", url: /^(www\.)?(google\.com|recaptcha\.net|gstatic\.com)\/recaptcha\// },
    { name: "hCaptcha", what: "captcha", host: ["hcaptcha.com"] },
    { name: "Arkose Labs (FunCaptcha)", what: "captcha", host: ["arkoselabs.com", "funcaptcha.com"] },
    { name: "Forter", what: "fraud check", host: ["forter.com"], cookie: /^forterToken$/ },
    { name: "Riskified", what: "fraud check", host: ["riskified.com"] },
    { name: "Signifyd", what: "fraud check", host: ["signifyd.com"] },
    { name: "ThreatMetrix", what: "fraud check", host: ["online-metrix.net"] },
  ],

  hosting: [
    { name: "Akamai", what: "CDN", header: { "akamai-grn": true, "x-akamai-transformed": true, server: /^Akamai/, "server-timing": /\bak_p\b/ }, cookie: /^(akavpau_|akaalb_|AKA_A2$)/, maybe: { header: { "server-timing": /\bcdn-cache; ?desc=/ } } },
    { name: "Cloudflare", what: "CDN", header: { "cf-ray": true, server: /^cloudflare$/i } },
    { name: "CloudFront", what: "CDN", header: { "x-amz-cf-id": true, via: /cloudfront\.net/i } },
    { name: "Fastly", what: "CDN", header: { "x-fastly-request-id": true, "x-served-by": /^cache-\w+-\w+/ } },
    { name: "Vercel", what: "host", header: { "x-vercel-id": true, server: /^Vercel$/i } },
    { name: "Netlify", what: "host", header: { "x-nf-request-id": true, server: /^Netlify/i } },
    { name: "Amazon Web Services", what: "host", header: { "x-amzn-requestid": true, "x-amz-apigw-id": true, server: /^(awselb|AmazonS3)/i }, cookie: /^AWSALB/, maybe: { header: { "x-amz-request-id": true } } },
    { name: "Google Cloud", what: "host", header: { via: /\b1\.1 google\b/, server: /^Google Frontend/i } },
    { name: "Azure", what: "host", header: { "x-azure-ref": true }, cookie: /^ARRAffinity/ },
    { name: "Render", what: "host", header: { "x-render-origin-server": true, "rndr-id": true } },
    { name: "WP Engine", what: "host", header: { "x-powered-by": /WP Engine/i } },
    { name: "nginx", what: "web server", header: { server: /^(nginx|openresty)/i } },
    { name: "Apache", what: "web server", header: { server: /^Apache(\/|$)/i } },
    { name: "Caddy", what: "web server", header: { server: /^Caddy/i, via: /\bCaddy\b/i } },
    { name: "Varnish", what: "cache", header: { "x-varnish": true }, maybe: { header: { via: /varnish/i } } },
    { name: "Envoy", what: "proxy", header: { "x-envoy-upstream-service-time": true, server: /^(istio-)?envoy/i } },
  ],

  builtWith: [
    { name: "Shopify", what: "shop platform", host: ["myshopify.com"], url: /^[^/]+\/cdn\/shop(ifycloud)?\//, header: { "powered-by": /Shopify/i, "x-shopid": true }, global: ["Shopify"], cookie: /^_shopify_/, maybe: { host: ["cdn.shopify.com", "shopifysvc.com"] } },
    { name: "Salesforce Commerce Cloud", what: "shop platform", url: /\/on\/demandware\.(store|static)\//, header: { "x-dw-request-base-id": true }, cookie: /^(dwsid$|dwanonymous_)/, maybe: { host: ["cquotient.com"] } },
    { name: "Adobe Commerce (Magento)", what: "shop platform", url: /\/static\/version\d+\/frontend\//, cookie: /^(mage-|X-Magento-Vary$)/ },
    { name: "HCL Commerce (WebSphere)", what: "shop platform", url: /\/wcsstore\/|\/wcs\/(resources|shop)\//, cookie: /^WC_(PERSISTENT|SESSION_ESTABLISHED|USERACTIVITY)/ },
    { name: "BigCommerce", what: "shop platform", host: ["bigcommerce.com"] },
    { name: "WooCommerce", what: "shop platform", url: /\/wp-content\/plugins\/woocommerce\// },
    { name: "WordPress", what: "site builder", url: /\/wp-(content|includes|json)\// },
    { name: "Next.js", what: "framework", url: /\/_next\/(static|data|image)\b/, header: { "x-powered-by": /Next\.js/, "x-nextjs-cache": true }, dom: ["script#__NEXT_DATA__"], global: ["__next_f"] },
    { name: "Nuxt", what: "framework", url: /\/_nuxt\//, dom: ["#__NUXT_DATA__"], global: ["__NUXT__"] },
    { name: "SvelteKit", what: "framework", url: /\/_app\/immutable\// },
    { name: "React", what: "framework", prop: /^(__react(Container|Fiber|Props)\$|_reactRootContainer$)/ },
    { name: "Vue", what: "framework", prop: /^__vue(_app|)__$/, dom: ["[data-v-app]"] },
    { name: "Angular", what: "framework", dom: ["[ng-version]"] },
    { name: "jQuery", what: "library", global: ["jQuery"] },
    { name: "GraphQL", what: "API style", api: /\/graphql(\.json)?(\/|$)/i, sends: /^x-apollo-operation-name$/i, body: /"query"\s*:\s*"(\s|\\n)*(query|mutation|fragment|\{)/ },
    { name: "Express", what: "server code", header: { "x-powered-by": /^Express$/i } },
    { name: "ASP.NET", what: "server code", header: { "x-powered-by": /ASP\.NET/i, "x-aspnet-version": true }, cookie: /^(ASP\.NET_SessionId|\.AspNetCore\.)/ },
  ],

  services: [
    { name: "Google Tag Manager", what: "tags", host: ["googletagmanager.com"] },
    { name: "Ensighten", what: "tags", host: ["ensighten.com"] },
    { name: "Google Analytics", what: "analytics", host: ["google-analytics.com", "analytics.google.com"], cookie: /^_ga(_|$)/ },
    { name: "Adobe Experience Cloud", what: "analytics", host: ["demdex.net", "omtrdc.net", "adobedtm.com", "adobedc.net"], url: /\/ee\/(\w+\/)?v\d\/(interact|collect|identity\/acquire)$/, cookie: /^(AMCV_|kndctr_)/ },
    { name: "Segment", what: "analytics", host: ["segment.com", "segment.io"], cookie: /^ajs_anonymous_id$/ },
    { name: "PostHog", what: "analytics", host: ["posthog.com"], cookie: /^ph_phc_/ },
    { name: "Quantum Metric", what: "session replay", host: ["quantummetric.com"], cookie: /^QuantumMetric/ },
    { name: "Microsoft Clarity", what: "session replay", host: ["clarity.ms"] },
    { name: "Medallia", what: "surveys", host: ["medallia.com", "kampyle.com"], cookie: /^kampyle/ },
    { name: "Qualtrics", what: "surveys", host: ["qualtrics.com"] },
    { name: "Sentry", what: "monitoring", host: ["sentry.io", "sentry-cdn.com"] },
    { name: "Datadog", what: "monitoring", host: ["datadoghq.com", "datadoghq-browser-agent.com"], url: /^browser-intake-([\w-]+-)?datadoghq\.(com|eu)\// },
    { name: "New Relic", what: "monitoring", host: ["newrelic.com", "nr-data.net"] },
    { name: "Dynatrace", what: "monitoring", host: ["dynatrace.com"], cookie: /^(dtCookie|rxVisitor)$/ },
    { name: "Akamai mPulse", what: "monitoring", host: ["go-mpulse.net", "akstat.io"] },
    { name: "Cloudflare Web Analytics", what: "monitoring", host: ["cloudflareinsights.com"] },
    { name: "Google Ads", what: "ads", host: ["doubleclick.net", "googlesyndication.com", "googleadservices.com", "adtrafficquality.google"], url: /^www\.google\.com\/ccm\// },
    { name: "Meta Pixel", what: "ads", url: /^(connect\.facebook\.net\/(\w+\/fbevents\.js|signals\/)|www\.facebook\.com\/tr\b)/, cookie: /^_fbp$/ },
    { name: "Algolia", what: "search", host: ["algolia.net", "algolianet.com", "algolia.io"] },
    { name: "Constructor", what: "search", host: ["cnstrc.com"], cookie: /^ConstructorioID_/ },
    { name: "Bloomreach", what: "search", host: ["bloomreach.com", "brsrvr.com"] },
    { name: "Stripe", what: "payments", host: ["stripe.com", "stripe.network"], cookie: /^__stripe_/ },
    { name: "PayPal", what: "payments", host: ["paypal.com", "paypalobjects.com"] },
    { name: "Braintree", what: "payments", host: ["braintreegateway.com", "braintree-api.com"] },
    { name: "Adyen", what: "payments", host: ["adyen.com"] },
    { name: "Klarna", what: "payments", host: ["klarna.com", "klarnacdn.net", "klarnaservices.com"] },
    { name: "Affirm", what: "payments", host: ["affirm.com"] },
    { name: "Shop Pay", what: "payments", host: ["shop.app"] },
    { name: "Auth0", what: "login", host: ["auth0.com"] },
    { name: "Okta", what: "login", host: ["okta.com", "oktacdn.com"] },
    { name: "Amazon Cognito", what: "login", host: ["amazoncognito.com"], url: /^cognito-(idp|identity)\.[\w-]+\.amazonaws\.com\// },
    { name: "Google sign-in", what: "login", url: /^accounts\.google\.com\/gsi\// },
    { name: "Firebase", what: "backend", host: ["firebaseio.com"], url: /^(identitytoolkit|securetoken|firestore|firebaseinstallations)\.googleapis\.com\// },
    { name: "Supabase", what: "backend", host: ["supabase.co"] },
    { name: "Bazaarvoice", what: "reviews", host: ["bazaarvoice.com"] },
    { name: "PowerReviews", what: "reviews", host: ["powerreviews.com"] },
    { name: "OneTrust", what: "consent", host: ["onetrust.com", "cookielaw.org"], cookie: /^OptanonConsent$/ },
    { name: "TrustArc", what: "consent", host: ["trustarc.com"] },
  ],
};
