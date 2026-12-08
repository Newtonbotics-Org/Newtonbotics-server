const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function parseMonthYear(monthInput, yearInput) {
  const month = Number(monthInput);
  const year = Number(yearInput);

  if (!Number.isInteger(month) || month < 1 || month > 12) {
    return { valid: false, error: 'Month must be an integer between 1 and 12' };
  }
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    return { valid: false, error: 'Year must be an integer between 2000 and 2100' };
  }

  return { valid: true, month, year };
}

function formatMonthKey(month, year) {
  return `${year}-${String(month).padStart(2, '0')}`;
}

function formatMonthLabel(month, year) {
  const monthName = MONTH_NAMES[month - 1] || `Month ${month}`;
  return `${monthName} ${year}`;
}

function getMonthDateRange(month, year) {
  const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
  return { start, end };
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function sanitizeUrl(value) {
  if (!value || typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('/')) {
    return trimmed;
  }
  return '';
}

function formatDateDisplay(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

async function fetchMonthlyPublishedNews(NewsModel, month, year) {
  const { start, end } = getMonthDateRange(month, year);
  return NewsModel.find({
    isPublished: true,
    $or: [
      { publishedAt: { $gte: start, $lt: end } },
      { publishedAt: null, createdAt: { $gte: start, $lt: end } },
      { publishedAt: { $exists: false }, createdAt: { $gte: start, $lt: end } },
    ],
  })
    .populate('categoryId', 'name')
    .sort({ publishedAt: 1, createdAt: 1 })
    .lean();
}

async function findExistingMonthlyCampaign(NewsletterCampaignModel, monthKey) {
  return NewsletterCampaignModel.findOne({
    status: { $ne: 'cancelled' },
    $or: [
      { 'metadata.monthlyKey': monthKey },
      { tags: { $all: ['monthly-newsletter', monthKey] } },
    ],
  })
    .sort({ createdAt: -1 })
    .lean();
}

function buildMonthlyNewsletterContent({
  month,
  year,
  articles = [],
  frontendBaseUrl = process.env.FRONTEND_URL || process.env.APP_BASE_URL || 'http://localhost:3000',
}) {
  const monthKey = formatMonthKey(month, year);
  const monthLabel = formatMonthLabel(month, year);
  const baseFrontend = String(frontendBaseUrl).replace(/\/+$/, '');

  const normalizedArticles = articles.map((article) => {
    const id = String(article._id || article.id || '');
    const publishedDate = article.publishedAt || article.createdAt || null;
    const articleUrl = id ? `${baseFrontend}/news/${encodeURIComponent(id)}` : '';
    const externalFormUrl = sanitizeUrl(article.application?.formLink);
    const imageUrl = sanitizeUrl(article.featuredImageUrl);
    const categoryName =
      typeof article.categoryId === 'object' && article.categoryId !== null
        ? article.categoryId.name || ''
        : '';

    return {
      _id: id,
      title: String(article.title || '').trim(),
      excerpt: String(article.excerpt || '').trim(),
      content: String(article.content || '').trim(),
      featuredImageUrl: imageUrl,
      publishedAt: publishedDate,
      categoryName,
      url: articleUrl,
      externalFormUrl,
      tags: Array.isArray(article.tags) ? article.tags : [],
    };
  });

  const storySections = normalizedArticles
    .map((story) => {
      const dateText = formatDateDisplay(story.publishedAt);
      const metaParts = [dateText, story.categoryName].filter(Boolean);
      const metaHtml = metaParts.length
        ? `<p style="margin:0 0 10px 0;font-size:13px;color:#6b7280;">${escapeHtml(metaParts.join(' • '))}</p>`
        : '';

      const imageHtml = story.featuredImageUrl
        ? `<div style="margin:0 0 14px 0;"><img src="${escapeHtml(story.featuredImageUrl)}" alt="${escapeHtml(story.title)}" style="width:100%;max-height:280px;object-fit:cover;border-radius:8px;display:block;" /></div>`
        : '';

      const bodyText = story.excerpt || story.content;
      const bodyHtml = bodyText
        ? `<p style="margin:0 0 14px 0;font-size:15px;line-height:1.6;color:#374151;white-space:pre-line;">${escapeHtml(bodyText)}</p>`
        : '';

      const links = [];
      if (story.url) {
        links.push(
          `<a href="${escapeHtml(story.url)}" style="display:inline-block;padding:8px 14px;background:#4f46e5;color:#ffffff;text-decoration:none;border-radius:6px;font-size:13px;font-weight:600;">Read Full Story</a>`
        );
      }
      if (story.externalFormUrl) {
        links.push(
          `<a href="${escapeHtml(story.externalFormUrl)}" style="display:inline-block;padding:8px 14px;background:#f3f4f6;color:#111827;text-decoration:none;border-radius:6px;font-size:13px;font-weight:600;margin-left:8px;">Apply / Register</a>`
        );
      }
      const linksHtml = links.length ? `<div>${links.join('')}</div>` : '';

      return `
        <article style="margin:0 0 24px 0;padding:20px;border:1px solid #e5e7eb;border-radius:10px;background:#ffffff;">
          <h2 style="margin:0 0 6px 0;font-size:20px;line-height:1.35;color:#111827;">${escapeHtml(story.title)}</h2>
          ${metaHtml}
          ${imageHtml}
          ${bodyHtml}
          ${linksHtml}
        </article>
      `.trim();
    })
    .join('\n');

  const countLabel = `${normalizedArticles.length} ${normalizedArticles.length === 1 ? 'story' : 'stories'}`;
  const title = `NewtonBotics Monthly Newsletter — ${monthLabel}`;
  const subject = `NewtonBotics Monthly Digest: ${monthLabel}`;
  const excerpt = `Published news highlights from NewtonBotics for ${monthLabel} (${countLabel}).`;

  const content = `
    <div style="font-family:Inter,Arial,sans-serif;color:#111827;">
      <div style="padding:20px 24px;margin-bottom:24px;border-radius:10px;background:linear-gradient(135deg,#667eea 0%,#764ba2 100%);color:#ffffff;">
        <p style="margin:0 0 6px 0;font-size:12px;letter-spacing:0.08em;text-transform:uppercase;opacity:0.9;">NewtonBotics Robotics Club • ${escapeHtml(monthLabel)}</p>
        <h1 style="margin:0 0 8px 0;font-size:24px;line-height:1.3;">${escapeHtml(title)}</h1>
        <p style="margin:0;font-size:14px;opacity:0.95;">${escapeHtml(excerpt)}</p>
      </div>
      ${storySections}
    </div>
  `.trim();

  return {
    month,
    year,
    monthKey,
    monthLabel,
    title,
    subject,
    excerpt,
    content,
    template: 'news',
    tags: ['monthly-newsletter', monthKey],
    articles: normalizedArticles,
  };
}

module.exports = {
  parseMonthYear,
  formatMonthKey,
  formatMonthLabel,
  getMonthDateRange,
  fetchMonthlyPublishedNews,
  findExistingMonthlyCampaign,
  buildMonthlyNewsletterContent,
};
