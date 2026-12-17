// Admin is not ported to Cloudflare. The Cloudflare build sets
// NEXT_PUBLIC_WEBWHEN_NO_ADMIN=1 (scripts/cf-build.sh): the sidebar hides the
// link and middleware.ts answers /admin with a 404. Unset (the GKE build),
// admin is unchanged.
export const adminEnabled = process.env.NEXT_PUBLIC_WEBWHEN_NO_ADMIN !== '1'
