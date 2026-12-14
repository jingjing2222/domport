<?php
/**
 * Plugin Name: Field Notes
 * Version: 1.0.1
 * Description: Walking journal with a subscriber notebook and an interactive counter block.
 */
defined('ABSPATH') || exit;
define('FIELD_NOTES_VERSION', '1.0.1');
function notes_asset($name) {
    return plugins_url('field-notes/' . $name, __FILE__);
}
foreach (['wp_head', 'wp_footer'] as $hook) {
    add_action($hook, function () use ($hook) { echo "<!-- {$hook}:start -->\n"; }, PHP_INT_MIN);
    add_action($hook, function () use ($hook) { echo "<!-- {$hook}:end -->\n"; }, PHP_INT_MAX);
}
add_action('init', function () {
    // Both blocks use the same Interactivity runtime. Keep them in one
    // static graph so neither store can hydrate while its peer is loading.
    wp_register_script_module('field-notes/counter', notes_asset('counter.mjs'),
        ['@wordpress/interactivity', '@wordpress/block-library/navigation/view'], FIELD_NOTES_VERSION);
    register_block_type('field-notes/counter', [
        'api_version'=>3, 'supports'=>['interactivity'=>true], 'render_callback'=>function () {
            if (!is_singular() && !doing_action('wp_body_open')) return '';
            return wp_interactivity_process_directives(
                '<div class="step-counter" data-wp-interactive="field-notes" ' .
                wp_interactivity_data_wp_context(['count'=>0]) . '>' .
                '<button id="take-step" type="button" disabled data-wp-init="callbacks.ready" data-wp-on--click="actions.advance">Take one step</button> ' .
                '<output id="steps" data-wp-text="context.count"></output></div>');
        }
    ]);
});
add_action('wp_enqueue_scripts', function () {
    $version = FIELD_NOTES_VERSION;
    wp_enqueue_style('field-notes', notes_asset('notes.css'), [], $version);
    wp_enqueue_script('notes-head', notes_asset('header.js'), ['jquery'], $version);
    $settings = [
        'rest'=>rest_url('field-notes/v1/notebook'),
        'ajax'=>admin_url('admin-ajax.php'),
        'restNonce'=>wp_create_nonce('wp_rest'),
        'ajaxNonce'=>wp_create_nonce('read_notes'),
    ];
    wp_add_inline_script('notes-head', 'window.walkLog=["config"];window.walkSettings=' .
        wp_json_encode($settings) . ';', 'before');
    wp_add_inline_script('notes-head', 'walkLog.push("after-header");', 'after');
    wp_enqueue_script('notes-deferred', notes_asset('deferred.js'), ['notes-head'], $version,
        ['strategy'=>'defer','in_footer'=>false]);
    wp_enqueue_script('notes-async', notes_asset('async.js'), ['notes-head'], $version,
        ['strategy'=>'async','in_footer'=>true]);
    wp_enqueue_script('notes-footer', notes_asset('footer.js'), ['notes-head'], $version, true);
    wp_enqueue_script_module('field-notes/counter');
});
add_action('wp_body_open', function () {
    ?>
    <aside id="field-notes" aria-label="Walk planner">
        <a id="all-notes" href="<?php echo esc_url(home_url('/')); ?>">All walks</a>
        <ol id="recent-walks">
        <?php foreach (get_posts(['numberposts'=>2]) as $walk) : ?>
            <li><a href="<?php echo esc_url(get_permalink($walk)); ?>"><?php echo esc_html($walk->post_title); ?></a></li>
        <?php endforeach; ?>
        </ol>
        <form id="find-walk" method="get" action="<?php echo esc_url(home_url('/')); ?>">
            <label>Find a walk <input id="search-terms" type="search" name="s"></label>
            <button type="submit">Search walks</button>
        </form>
        <form id="send-note" method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
            <input type="hidden" name="action" value="save_note">
            <?php wp_nonce_field('save_note', 'confirmation', false); ?>
            <label>Trail note <input id="note" name="note" required></label>
            <button type="submit">Send note</button>
        </form>
        <?php if (isset($_GET['sent'])) : ?><p id="receipt">Note received</p><?php endif; ?>
        <?php if (!is_singular()) echo do_blocks('<!-- wp:field-notes/counter /-->'); ?>
        <p id="reader"><?php echo is_user_logged_in() ? 'Subscriber' : 'Visitor'; ?></p>
        <?php if (is_user_logged_in()) : ?>
            <a id="sign-out" href="<?php echo esc_url(wp_logout_url(home_url('/'))); ?>">Sign out</a>
        <?php else : ?>
            <a id="sign-in" href="<?php echo esc_url(wp_login_url(home_url('/'))); ?>">Sign in</a>
        <?php endif; ?>
        <button id="rest" type="button">Read notebook</button><output id="rest-result"></output>
        <button id="ajax" type="button">Read notes</button><output id="ajax-result"></output>
        <img id="marker" width="48" height="48" alt="Trail marker"
            src="<?php echo esc_url(wp_get_attachment_url(get_option('field_notes_marker'))); ?>">
        <iframe id="weather" title="Walking forecast" width="180" height="52"
            src="<?php echo esc_url(notes_asset('forecast.html')); ?>"></iframe>
    </aside>
    <?php
});
function save_field_note() {
    check_admin_referer('save_note', 'confirmation');
    if (empty($_POST['note']) || !is_string($_POST['note'])) wp_die('Missing trail note', '', ['response'=>400]);
    update_option('field_notes_receipts', (int)get_option('field_notes_receipts', 0) + 1);
    wp_safe_redirect(add_query_arg('sent', '1', home_url('/')), 303);
    exit;
}
add_action('admin_post_nopriv_save_note', 'save_field_note');
add_action('admin_post_save_note', 'save_field_note');
add_action('rest_api_init', function () {
    register_rest_route('field-notes/v1', '/notebook', [
        'methods'=>'GET',
        'callback'=>function () { return ['result'=>'subscriber']; },
        'permission_callback'=>function () { return current_user_can('read'); },
    ]);
});
function read_field_notes() {
    if (!check_ajax_referer('read_notes', 'confirmation', false) || !current_user_can('read')) {
        wp_send_json_error(['result'=>'denied'], 403);
    }
    wp_send_json_success(['result'=>'subscriber']);
}
add_action('wp_ajax_read_notes', 'read_field_notes');
add_action('wp_ajax_nopriv_read_notes', 'read_field_notes');
