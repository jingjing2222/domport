<?php
chdir('/var/www/html' . $fixtureConfig['corePath']);
$_SERVER['HTTP_HOST'] = $fixtureConfig['host'];
$_SERVER['HTTPS'] = 'on';
$_SERVER['SERVER_PORT'] = (string) $fixtureConfig['port'];
$_SERVER['REQUEST_URI'] = $fixtureConfig['homePath'];
$_SERVER['SCRIPT_NAME'] = $fixtureConfig['homePath'] . 'index.php';
define('WP_USE_THEMES', false);
require 'wp-load.php';
require_once ABSPATH . 'wp-admin/includes/user.php';
$seed = $fixtureConfig['seed'];
$home = rtrim('https://' . $fixtureConfig['host'] . $fixtureConfig['homePath'], '/');
$core = rtrim('https://' . $fixtureConfig['host'] . $fixtureConfig['corePath'], '/');
if ($fixtureAction === 'configure') {
    update_option('siteurl', $core);
    update_option('home', $home);
    update_option('blogname', $seed['title']);
    update_option('permalink_structure', '/%postname%/');
    update_option('show_avatars', 0);
    update_option('blog_public', 0);
    update_option('default_comment_status', 'closed');
    update_option('default_ping_status', 'closed');
    update_option('timezone_string', 'UTC');
    switch_theme($fixtureConfig['theme']['slug']);
    flush_rewrite_rules(false);
    exit;
}
if (get_option('siteurl') !== $core || get_option('home') !== $home ||
    wp_get_theme()->get('Version') !== $fixtureConfig['theme']['version'] ||
    get_stylesheet() !== $fixtureConfig['theme']['slug'] || !defined('FIELD_NOTES_VERSION')) exit(31);
if ($fixtureAction === 'reset') {
    // Only the fresh test database exists on this internal network.
    foreach (get_posts(['numberposts'=>-1, 'post_type'=>['post','page','attachment'], 'post_status'=>'any']) as $post) {
        wp_delete_post($post->ID, true);
    }
    delete_option('field_notes_receipts');
    foreach ($seed['posts'] as $item) {
        $blocks = '<!-- wp:paragraph --><p>' . esc_html($item['text']) . '</p><!-- /wp:paragraph -->' .
            '<!-- wp:html --><a href="#details" id="read-details">Read details</a><!-- /wp:html -->' .
            '<!-- wp:paragraph {"anchor":"details"} --><p id="details">' . esc_html($item['detail']) . '</p><!-- /wp:paragraph -->' .
            '<!-- wp:field-notes/counter /-->';
        $id = wp_insert_post(['post_title'=>$item['title'], 'post_name'=>$item['slug'],
            'post_status'=>'publish', 'post_date'=>$item['date'], 'post_date_gmt'=>$item['date'],
            'post_content'=>$blocks, 'post_type'=>'post', 'comment_status'=>'closed'], true);
        if (is_wp_error($id)) exit(32);
    }
    // Use the ordinary uploads path and attachment APIs rather than a hardcoded URL.
    $asset = wp_upload_bits('marker.png', null, file_get_contents(ABSPATH . 'wp-includes/images/w-logo-blue.png'),
        '2025-04-01 12:00:00');
    if ($asset['error']) exit(33);
    $id = wp_insert_attachment(['post_title'=>'Trail marker','post_mime_type'=>'image/png',
        'post_status'=>'inherit'], $asset['file'], 0, true);
    if (is_wp_error($id)) exit(34);
    update_option('field_notes_marker', $id);
    flush_rewrite_rules(false);
}
if ($fixtureAction === 'create') {
    if (username_exists($fixtureConfig['account'])) exit(35);
    $id = wp_insert_user(['user_login'=>$fixtureConfig['account'], 'user_pass'=>$fixtureConfig['password'],
        'user_email'=>$fixtureConfig['account'] . '@example.invalid', 'display_name'=>'Test reader', 'role'=>'subscriber']);
    if (is_wp_error($id)) exit(36);
    update_user_meta($id, 'show_admin_bar_front', 'false');
    echo $id;
    exit;
}
if ($fixtureAction === 'expire' || $fixtureAction === 'delete') {
    $user = get_user_by('login', $fixtureConfig['account']);
    if (!$user || $user->roles !== ['subscriber']) exit(37);
    $sessions = WP_Session_Tokens::get_instance($user->ID);
    $sessions->destroy_all();
    if ($sessions->get_all()) exit(38);
    if ($fixtureAction === 'delete') {
        if (!wp_delete_user($user->ID) || username_exists($fixtureConfig['account'])) exit(39);
    }
    exit;
}
$list = [];
foreach (get_posts(['numberposts'=>-1]) as $post) {
    $list[] = [$post->post_name, $post->post_title, $post->post_date, hash('sha256', $post->post_content)];
}
echo wp_json_encode(['posts'=>$list, 'receipts'=>(int)get_option('field_notes_receipts', 0),
    'readers'=>count(get_users(['role'=>'subscriber'])), 'plugin'=>FIELD_NOTES_VERSION,
    'theme'=>get_stylesheet(), 'home'=>home_url('/'), 'core'=>site_url('/')]);
