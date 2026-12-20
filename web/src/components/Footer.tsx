import { useTranslation } from 'react-i18next';

export default function Footer() {
    const { t } = useTranslation();
    return (
        <footer className="bg-bg text-center text-[0.85rem] text-nav [&_a]:text-white [&_i]:opacity-90">
            <div className="mx-auto w-full max-w-[1280px] px-5 py-4">
                <div>
                    {t('footer_powered_by')}{' '}
                    <a
                        target="_blank"
                        rel="noreferrer"
                        href="https://github.com/ROZ-MOFUMOFU-ME/namp/"
                    >
                        NAMP
                    </a>{' '}
                    {t('footer_forked_by')}{' '}
                    <a
                        target="_blank"
                        rel="noreferrer"
                        href="https://github.com/ROZ-MOFUMOFU-ME/"
                    >
                        ROZ
                    </a>
                    {t('footer_credits')}{' '}
                    {/* A proper name, identical in every language, linked to
                        the license text that actually applies. */}
                    <a
                        target="_blank"
                        rel="noreferrer"
                        href="https://github.com/ROZ-MOFUMOFU-ME/namp/blob/main/LICENSE"
                    >
                        GNU GPL v2.0
                    </a>
                    .
                </div>

                <div className="mt-2.5 break-all text-xs leading-[1.9]">
                    <i className="fas fa-heart fa-fw" /> {t('footer_donating')}
                    &nbsp;&nbsp;
                    <i className="fab fa-bitcoin fa-fw" /> BTC:
                    3FpbJ5cotwPZQn9fcdZrPv4h72XquzEvez&nbsp;&nbsp;
                    <i className="fab fa-ethereum fa-fw" /> ETH:
                    0xc664a0416c23b1b13a18e86cb5fdd1007be375ae&nbsp;&nbsp; LTC:
                    Lh96WZ7Rw9Wf4GDX2KXpzieneZFV5Xe5ou
                    <br />
                    <i className="fab fa-bitcoin fa-fw" /> BCH:
                    pzdsppue8uwc20x35psaqq8sgchkenr49c0qxzazxu&nbsp;&nbsp;
                    <i className="fab fa-ethereum fa-fw" /> ETC:
                    0xc664a0416c23b1b13a18e86cb5fdd1007be375ae&nbsp;&nbsp;
                    <i className="fas fa-cat fa-fw" /> MONA:
                    mona1qtyk2cl89wz3kl4kqa2jjku7948phqhcqt80g4z
                </div>

                <div className="mt-2.5 text-xs leading-[1.9]">
                    <i className="fas fa-comments fa-fw" />{' '}
                    {t('footer_contact')}
                    &nbsp;&nbsp;
                    <a
                        target="_blank"
                        rel="noreferrer"
                        href="https://twitter.com/ROZ_mofumofu_me"
                        aria-label="X / Twitter"
                    >
                        <i className="fab fa-x-twitter fa-fw" />
                    </a>
                    &nbsp;&nbsp;|&nbsp;&nbsp;
                    <a
                        href="mailto:mail@mofumofu.me"
                        aria-label={t('common_email')}
                    >
                        <i className="fas fa-envelope fa-fw" />
                    </a>
                    &nbsp;&nbsp;|&nbsp;&nbsp;
                    <a
                        target="_blank"
                        rel="noreferrer"
                        href="https://discord.gg/zHUdQy2NzU"
                        aria-label="Discord"
                    >
                        <i className="fab fa-discord fa-fw" />
                    </a>
                    &nbsp;&nbsp;|&nbsp;&nbsp;
                    {/* shields.io "social" badge: the white GitHub-style star
                        button, auto-sized to its content (no stray white box
                        like the old fixed-width ghbtns iframe). */}
                    <a
                        href="https://github.com/ROZ-MOFUMOFU-ME/namp"
                        target="_blank"
                        rel="noreferrer"
                        className="ml-1 inline-flex align-middle"
                        aria-label="Star NAMP on GitHub"
                    >
                        <img
                            src="https://img.shields.io/github/stars/ROZ-MOFUMOFU-ME/namp?style=social"
                            alt="GitHub stars"
                            className="h-5"
                        />
                    </a>
                </div>
            </div>
        </footer>
    );
}
