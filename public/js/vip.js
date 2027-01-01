// OpenVibe.VIP — progressive touches only; every page and form works without this file.
(function () {
    'use strict';
    document.documentElement.classList.add('js');
    function wire() {
        // Dashboard rule form: show the plan/perk pickers only for the requirement that uses them.
        var form = document.querySelector('form[action$="/rules"]');
        if (!form) return;
        var req = form.querySelector('select[name=requirement]');
        var plan = form.querySelector('select[name=plan_id]');
        var perk = form.querySelector('select[name=perk_key]');
        function sync() {
            if (plan) plan.closest('label').hidden = req.value !== 'plan';
            if (perk) perk.closest('label').hidden = req.value !== 'perk';
        }
        if (req) { req.addEventListener('change', sync); sync(); }
    }
    // Payments closed: Shared's note (ov-payments-note.js) inside the box the server wrote, over its words. Billing's
    // words when the page carries them; without them, Shared's own "we can't check" note. No OVPayments: the words stay.
    function notes() {
        var P = window.OVPayments;
        if (!P) return;
        Array.prototype.forEach.call(document.querySelectorAll('[data-payments="closed"]:not([data-drawn])'), function (box) {
            var title = box.getAttribute('data-title');
            var message = box.getAttribute('data-message');
            box.replaceChildren(P.note(P.closed(title && message ? { open: false, title: title, message: message } : null),
                { heading: box.getAttribute('data-heading') === 'h2' ? 'h2' : 'h3' }));
            box.setAttribute('data-drawn', '');
        });
    }
    function start() { wire(); notes(); }
    document.addEventListener('DOMContentLoaded', start);
    document.addEventListener('ov:boost:load', start);   // boost swaps <main> without a reload: wire the new content too
})();
