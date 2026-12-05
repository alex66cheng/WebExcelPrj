// FA 備案系統 > Master Data sub-nodes, in sidebar order. Each opens the shared
// MasterTable page (/master/:slug); the slug matches WebSideAPI/fa-master/schema.json.
// Labels are intentionally English-only.
export const MASTER_TABLES: { slug: string; label: string; to: string }[] = [
  { slug: 'customs', label: 'Customs', to: '/master/customs' },
  { slug: 'parts', label: 'Parts', to: '/master/parts' },
  { slug: 'languages', label: 'Languages', to: '/master/languages' },
  { slug: 'parts-customer', label: 'PartsCustomer', to: '/master/parts-customer' },
  { slug: 'parts-origin', label: 'PartsOrigin', to: '/master/parts-origin' },
  { slug: 'parts-language', label: 'PartsLanguage', to: '/master/parts-language' },
  { slug: 'parts-attachment', label: 'PartsAttachment', to: '/master/parts-attachment' },
  { slug: 'hs-declaration', label: 'HS_declaration', to: '/master/hs-declaration' },
];
