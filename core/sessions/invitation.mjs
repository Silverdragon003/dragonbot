// Also cover a custom hostname, including a previously configured domain.
export const hasCallLink=s=>/\b[a-z0-9-]+\.trycloudflare\.com\b|\/(?:#|%23)[a-f0-9]{48}/i.test(s);
