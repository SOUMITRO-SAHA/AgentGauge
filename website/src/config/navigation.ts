export const primaryNav = [
	{ href: '/#product', label: 'Product' },
	{ href: '/downloads', label: 'Downloads' },
	{ href: '/docs', label: 'Docs' },
	{ href: '/integrations', label: 'Integrations' },
	{ href: '/changelog', label: 'Changelog' },
] as const;

export const footerNav = [
	{
		title: 'Product',
		links: [
			{ href: '/#product', label: 'Screens' },
			{ href: '/#integrations', label: 'Integrations' },
			{ href: '/#widgets', label: 'macOS widget' },
			{ href: '/downloads', label: 'Downloads' },
		],
	},
	{
		title: 'Learn',
		links: [
			{ href: '/docs', label: 'Documentation' },
			{ href: '/install', label: 'Install with an agent' },
			{ href: '/troubleshooting', label: 'Troubleshooting' },
			{ href: '/#faq', label: 'FAQ' },
		],
	},
	{
		title: 'Project',
		links: [
			{ href: '/changelog', label: 'Changelog' },
			{ href: '/roadmap', label: 'Roadmap' },
			{ href: '/contributing', label: 'Contributing' },
			{ href: '/privacy', label: 'Privacy' },
			{ href: '/license', label: 'License' },
		],
	},
] as const;
