export type LegalSlug = 'privacy' | 'terms' | 'abuse' | 'copyright';

export interface LegalSection {
  number: string;
  heading: string;
  paragraphs: string[];
  bullets?: string[];
}

export interface LegalDocument {
  slug: LegalSlug;
  navLabel: string;
  title: string;
  summary: string;
  updatedAt: string;
  sections: LegalSection[];
}

export const LEGAL_DOCUMENTS: LegalDocument[] = [
  {
    slug: 'privacy',
    navLabel: 'Privacy Policy',
    title: 'Privacy Policy',
    summary:
      'How F10, operated under Artic Lab, collects, uses, stores, and protects account and connected-page information.',
    updatedAt: 'December 2026',
    sections: [
      {
        number: '01.',
        heading: 'Information We Collect',
        paragraphs: [
          'When you use F10, we collect only the information required to authenticate your account, manage connected Facebook Pages, and schedule or publish video content at your direction.',
        ],
        bullets: [
          'Account details such as your name, email address, and workspace preferences.',
          'Authorized Meta/Facebook Page identifiers and access tokens granted through official OAuth flows.',
          'Media files, captions, schedules, and publishing status logs created inside your workspace.',
          'Basic technical data required for security, uptime, and diagnosing failed uploads.',
        ],
      },
      {
        number: '02.',
        heading: 'How We Use Your Information',
        paragraphs: [
          'Artic Lab processes your information solely to deliver and improve F10’s multi-page publishing workflow.',
        ],
        bullets: [
          'To upload, validate, and publish Reels to the exact Facebook Pages you authorize.',
          'To maintain queue reliability, retry transient network errors, and display delivery status.',
          'To prevent unauthorized access, automated spam, and violations of platform policies.',
          'To communicate important service notices, security updates, or account-related support.',
        ],
      },
      {
        number: '03.',
        heading: 'Third-Party Platforms & Data Sharing',
        paragraphs: [
          'We do not sell, rent, or trade your personal information or connected page data to advertisers or data brokers. Data is transmitted to Meta Platforms strictly to execute publishing actions you explicitly request.',
          'We may share limited records with trusted infrastructure providers bound by confidentiality obligations, or when required by applicable law.',
        ],
      },
      {
        number: '04.',
        heading: 'Retention, Revocation & Deletion',
        paragraphs: [
          'You may disconnect any Facebook Page or revoke F10’s permissions at any time through your account settings or directly inside Facebook Business Integrations. Once revoked, scheduled uploads targeting that page stop immediately and associated tokens are removed.',
          'Upon account deletion, personal records and temporary media buffers are purged within a reasonable operational window, except where limited retention is required for legal compliance or abuse prevention.',
        ],
      },
      {
        number: '05.',
        heading: 'Security Safeguards',
        paragraphs: [
          'Access tokens and sensitive credentials are protected using encrypted storage and transport protocols. No online service can guarantee absolute immunity from risk, so we recommend enabling two-factor authentication on your Meta accounts and limiting workspace access to trusted team members.',
        ],
      },
    ],
  },
  {
    slug: 'terms',
    navLabel: 'Terms & Conditions',
    title: 'Terms & Conditions',
    summary:
      'The rules governing your access to and use of F10, a software product developed and maintained by Artic Lab.',
    updatedAt: 'December 2026',
    sections: [
      {
        number: '01.',
        heading: 'Acceptance of Terms',
        paragraphs: [
          'By accessing or using F10, you agree to be bound by these Terms & Conditions as well as our Privacy Policy, Platform Abuse Policy, and Anti-Piracy & Copyright Policy. If you are using F10 on behalf of an organization or agency, you confirm you have authority to bind that entity.',
        ],
      },
      {
        number: '02.',
        heading: 'Eligibility & Account Responsibility',
        paragraphs: [
          'You must hold legitimate administrative or publishing permissions for every Facebook Page you connect to F10. You are responsible for safeguarding your login credentials, reviewing scheduled content prior to release, and all activity performed under your workspace.',
        ],
      },
      {
        number: '03.',
        heading: 'Platform Compliance',
        paragraphs: [
          'F10 operates alongside third-party APIs provided by Meta Platforms. Your use of F10 must comply with all applicable Meta Terms of Service, Community Standards, Developer Policies, and Advertising Guidelines. Artic Lab is not affiliated with, endorsed by, or sponsored by Meta Platforms.',
        ],
      },
      {
        number: '04.',
        heading: 'Content Ownership & License',
        paragraphs: [
          'You retain full ownership of all videos, captions, audio tracks, and creative assets you upload to F10. You grant Artic Lab a limited, temporary technical license strictly to store, process, transcode if necessary, and transmit those files to your designated pages.',
        ],
      },
      {
        number: '05.',
        heading: 'Service Availability & Liability',
        paragraphs: [
          'Artic Lab strives to maintain consistent publishing reliability, but third-party API changes, rate limits, or outages may interrupt scheduled deliveries. F10 is provided on an “as is” and “as available” basis without warranties of uninterrupted operation, reach, or monetization outcomes.',
          'To the maximum extent permitted by law, Artic Lab shall not be liable for indirect damages, lost profits, page restrictions, or account actions resulting from user content or third-party platform enforcement.',
        ],
      },
      {
        number: '06.',
        heading: 'Updates & Termination',
        paragraphs: [
          'We may modify these terms as F10 evolves. Continued use after updates take effect constitutes acceptance of the revised terms. Artic Lab reserves the right to suspend or terminate access for accounts that violate these terms or pose risk to our infrastructure or partner platforms.',
        ],
      },
    ],
  },
  {
    slug: 'abuse',
    navLabel: 'Platform Abuse',
    title: 'Platform Abuse Policy',
    summary:
      'Standards protecting Facebook Pages, audiences, and F10 infrastructure from spam, manipulation, and misuse.',
    updatedAt: 'December 2026',
    sections: [
      {
        number: '01.',
        heading: 'Zero Tolerance for Spam & Coordinated Manipulation',
        paragraphs: [
          'F10 is built for legitimate publishers, brands, and creator teams managing authentic page networks. Using bulk automation to manipulate feeds, deceive audiences, or evade platform safeguards is strictly prohibited.',
        ],
        bullets: [
          'Flooding pages with repetitive, deceptive, or auto-generated spam videos.',
          'Operating fake, impersonated, or misleading Facebook Pages for clickbait or phishing.',
          'Using F10 to evade Facebook rate limits, community strikes, or enforcement bans.',
          'Coordinating deceptive engagement schemes across connected accounts.',
        ],
      },
      {
        number: '02.',
        heading: 'Prohibited Content Categories',
        paragraphs: [
          'Users may not schedule, store, or publish any media or captions through F10 that contain or promote illegal activity, malware, scams, hate speech, harassment, sexually explicit exploitation, or dangerous misinformation.',
        ],
      },
      {
        number: '03.',
        heading: 'Technical & API Misuse',
        paragraphs: [
          'You may not attempt to reverse-engineer F10, bypass authentication controls, probe infrastructure vulnerabilities, scrape non-public data, or automate unauthorized access to another user’s workspace or Meta tokens.',
        ],
      },
      {
        number: '04.',
        heading: 'Enforcement Actions',
        paragraphs: [
          'When abuse is detected or credibly reported, Artic Lab may take immediate action without prior warning depending on severity:',
        ],
        bullets: [
          'Pausing active publishing queues and removing offending scheduled jobs.',
          'Temporarily throttling batch capacity while reviewing account legitimacy.',
          'Permanently terminating workspaces involved in repeated or severe abuse.',
          'Preserving necessary logs when cooperating with valid legal requests.',
        ],
      },
      {
        number: '05.',
        heading: 'Reporting Abuse',
        paragraphs: [
          'If you believe F10 is being used to distribute spam, impersonate a brand, or abuse Facebook Pages, please submit a report with relevant page links, timestamps, and a brief summary through Artic Lab’s official contact channel.',
        ],
      },
    ],
  },
  {
    slug: 'copyright',
    navLabel: 'Copyright & Piracy',
    title: 'Anti-Piracy & Copyright Policy',
    summary:
      'Rules regarding original media rights, third-party intellectual property, and takedown handling inside F10.',
    updatedAt: 'December 2026',
    sections: [
      {
        number: '01.',
        heading: 'Respect for Intellectual Property',
        paragraphs: [
          'You may only upload and distribute videos, music, clips, logos, and thumbnails through F10 that you created, own outright, or have explicit legal permission or licensing to publish on every selected Facebook Page.',
        ],
      },
      {
        number: '02.',
        heading: 'Prohibited Pirated Content',
        paragraphs: [
          'Artic Lab prohibits using F10 for bulk distribution of pirated or unauthorized material, including:',
        ],
        bullets: [
          'Re-uploading movies, TV broadcasts, live sports, or creator Reels without permission.',
          'Stripping watermarks, credit lines, or rights-management metadata to obscure ownership.',
          'Distributing unlicensed commercial music tracks, paid courses, or copyrighted software.',
          'Operating mirror pages designed specifically to repost stolen content at scale.',
        ],
      },
      {
        number: '03.',
        heading: 'Takedown & Infringement Notices',
        paragraphs: [
          'Rights holders or authorized agents who believe content queued or stored through F10 infringes their copyright may submit a written notice identifying the copyrighted work, the specific infringing material or page link, contact information, and a good-faith statement of ownership.',
          'Upon receiving a valid notice, Artic Lab may cancel pending queues, remove hosted temporary files, and notify the associated workspace owner.',
        ],
      },
      {
        number: '04.',
        heading: 'Repeat Infringer Policy',
        paragraphs: [
          'Accounts that accumulate repeated, verified copyright complaints or systematically attempt to automate pirated reposting will be permanently disabled under Artic Lab’s repeat infringer policy.',
        ],
      },
    ],
  },
];

export function getLegalDocument(slug: string | null): LegalDocument | null {
  if (!slug) return null;
  return LEGAL_DOCUMENTS.find((doc) => doc.slug === slug) ?? null;
}
