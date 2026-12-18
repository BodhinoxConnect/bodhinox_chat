<?php
/**
 * Removes everything the plugin stored: its webhooks, its options (with the secret) and the saved carts.
 *
 * @package BodhinoxConnect
 */

defined( 'ABSPATH' ) || exit;
defined( 'WP_UNINSTALL_PLUGIN' ) || exit;

$bodhinox_connect = get_option( 'bodhinox_connect' );
if ( is_array( $bodhinox_connect ) && ! empty( $bodhinox_connect['webhooks'] ) && function_exists( 'wc_get_webhook' ) ) {
	foreach ( (array) $bodhinox_connect['webhooks'] as $bodhinox_connect_id ) {
		$bodhinox_connect_webhook = wc_get_webhook( (int) $bodhinox_connect_id );
		if ( $bodhinox_connect_webhook ) {
			$bodhinox_connect_webhook->delete( true );
		}
	}
}
if ( function_exists( 'as_unschedule_all_actions' ) ) {
	as_unschedule_all_actions( 'bodhinox_connect_stop' );
}
delete_option( 'bodhinox_connect' );
delete_option( 'bodhinox_connect_label' );
delete_option( 'bodhinox_connect_widget' );

global $wpdb;
// phpcs:ignore WordPress.DB.DirectDatabaseQuery
$wpdb->query(
	$wpdb->prepare(
		"DELETE FROM {$wpdb->options} WHERE option_name LIKE %s OR option_name LIKE %s",
		$wpdb->esc_like( '_transient_bodhinox_cart_' ) . '%',
		$wpdb->esc_like( '_transient_timeout_bodhinox_cart_' ) . '%'
	)
);
